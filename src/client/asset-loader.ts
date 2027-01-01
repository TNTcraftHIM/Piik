// The external shell's loader, built into index.external.html by scripts/build-external-shell.mjs. It runs as an
// inline classic script before any module and loads the build from the mirror only when the browser enforces the
// import map's integrity and the mirror answers; otherwise it loads the page's own copy as index.html does. The server
// fills in the import map and this configuration. The static index.html never runs it.
import { leaveMirror, mirrorUsable, rememberMirrorFailure } from "./lib/verified-asset";

export interface AssetConfig {
  base: string;
  mirrorKey?: string;
  entryScript: string;
  entryStyle: string;
  preloads: readonly string[];
  integrity: Readonly<Record<string, string>>;
  wasmSizes?: Readonly<Record<string, number>>;
  probe: { good: string; bad: string };
}

/** The entry script and stylesheet share this deadline before any mirror module runs. */
export const MIRROR_REACH_MS = 2_500;

type Tag = "link" | "script";

/**
 * Starts the page from the mirror or from its own copy. `enforced` tells whether the browser enforces the import map's
 * integrity; `stallMs` is how long startup may go without one more of its mirror files arriving.
 */
export function loadAssets(config: AssetConfig, enforced: Promise<boolean>, stallMs: number): void {
  const { base, integrity, wasmSizes = {} } = config;
  // Older servers supply no opaque key. Keep their fallback local to this tab.
  const entry = config.mirrorKey ?? JSON.stringify([base, config.entryScript, config.entryStyle]);
  let stall: ReturnType<typeof setTimeout> | undefined;
  let watch: PerformanceObserver | undefined;
  const unwatch = () => { clearTimeout(stall); watch?.disconnect(); };
  const settle = () => { unwatch(); window.__piikBooting = false; };
  // Before index.html defines its panel, settling alone lets the panel show when the document finishes parsing.
  const fail = () => { settle(); window.__piikShowEntryFailure?.(); };
  window.__piikBooting = true;
  window.__piikBootReady = settle;
  const add = <K extends Tag>(tag: K, props: Partial<HTMLElementTagNameMap[K]>) =>
    document.head.appendChild(Object.assign(document.createElement(tag), props));
  const mirrored = (path: string) => ({ href: base + path, crossOrigin: "anonymous", referrerPolicy: "no-referrer" as const, integrity: integrity[path] });

  // The page's own copy, loaded as index.html loads it: the entry runs once its stylesheet applies.
  function loadOwn(styled: boolean) {
    delete window.__PIIK_ASSETS__;
    const start = () => add("script", { type: "module", src: config.entryScript, onerror: fail });
    // Once the origin is settled, fetch the module graph while CSS loads.
    // Only the script tag runs the entry and reports a module load failure.
    if (!styled) add("link", { rel: "stylesheet", href: config.entryStyle, onload: start, onerror: fail });
    const modules = styled ? config.preloads : new Set([config.entryScript, ...config.preloads]);
    for (const href of modules) add("link", { rel: "modulepreload", href });
    if (styled) start();
  }

  // Startup has stalled when none of its mirror files arrives for stallMs. Each file counts once and requests to the
  // server or elsewhere do not count, so other traffic cannot hold a stalled start open.
  function watchMirror() {
    const arrived = new Set<string>();
    const restart = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        settle();
        if (!leaveMirror()) window.__piikShowEntryFailure?.();
      }, stallMs);
    };
    watch = new PerformanceObserver(list => {
      for (const { name } of list.getEntries()) {
        if (!name.startsWith(`${base}/assets/`) || arrived.has(name)) continue;
        arrived.add(name);
        restart();
      }
    });
    watch.observe({ type: "resource" });
    restart();
  }

  // Fetch with integrity resolves after verification. Aborting the pair
  // releases a stalled sibling when the other file fails early.
  async function reachMirror() {
    const pending = new AbortController();
    const deadline = setTimeout(() => pending.abort(), MIRROR_REACH_MS);
    try {
      await Promise.all([config.entryStyle, config.entryScript].map(async path => {
        const response = await fetch(base + path, {
          mode: "cors", credentials: "omit", referrerPolicy: "no-referrer",
          integrity: integrity[path], signal: pending.signal,
        });
        if (!response.ok) throw new Error(`The mirror answered ${response.status}`);
      }));
    } catch (error) {
      pending.abort();
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  function loadMirror() {
    window.__PIIK_ASSETS__ = { base, integrity, wasmSizes, entry };
    watchMirror();
    const leave = (styled: boolean) => () => {
      unwatch();
      rememberMirrorFailure(entry);
      loadOwn(styled);
    };
    for (const path of config.preloads) add("link", { rel: "modulepreload", ...mirrored(path) });
    const { href: src, ...verified } = mirrored(config.entryScript);
    // A refused entry has not run either; the mirror's stylesheet is the same file and stays.
    const start = () => add("script", { type: "module", src, ...verified, onerror: leave(true) });
    add("link", { rel: "stylesheet", ...mirrored(config.entryStyle), onload: start, onerror: leave(false) });
  }

  // A page on loopback is the App's own window or a test, which its own server serves fastest.
  const own = location.pathname === "/app" || location.pathname === "/app/"
    || (loopback(location.hostname) && !loopback(new URL(base).hostname))
    || !integrity[config.entryStyle] || !integrity[config.entryScript] || !mirrorUsable(entry);
  if (own) loadOwn(false);
  else void enforced.then(yes => {
    if (!yes) return loadOwn(false);
    return reachMirror().then(loadMirror, () => {
      rememberMirrorFailure(entry);
      loadOwn(false);
    });
  });
}

function loopback(hostname: string): boolean {
  return /^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(hostname);
}

/** A browser that enforces the import map's integrity loads the module matching its digest and refuses the other. */
export function probeIntegrity(probe: AssetConfig["probe"]): Promise<boolean> {
  return Promise.all([
    import(/* @vite-ignore */ probe.good).then((module: { default?: unknown }) => module.default === 1, () => false),
    import(/* @vite-ignore */ probe.bad).then(() => false, () => true),
  ]).then(([good, refused]) => good && refused);
}

/** The shell's entry: reads the configuration the server filled in. Without one, index.html's panel shows. */
export function startAssetLoader(stallMs: number): void {
  const source = document.getElementById("piik-asset-config")?.textContent;
  if (!source) return;
  const config = JSON.parse(source) as AssetConfig;
  loadAssets(config, probeIntegrity(config.probe), stallMs);
}
