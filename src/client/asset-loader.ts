// The external shell's loader, built into index.external.html by scripts/build-external-shell.mjs. It runs as an
// inline classic script before any module and loads the build from the mirror only when the browser enforces the
// import map's integrity and the mirror answers; otherwise it loads the page's own copy as index.html does. The server
// fills in the import map and this configuration. The static index.html never runs it.
import { leaveMirror, mirrorUsable, rememberMirrorFailure } from "./lib/verified-asset";

export interface AssetConfig {
  base: string;
  entryScript: string;
  entryStyle: string;
  preloads: readonly string[];
  integrity: Readonly<Record<string, string>>;
  wasmSizes?: Readonly<Record<string, number>>;
  probe: { good: string; bad: string };
}

/** The entry stylesheet is small: a mirror that has not delivered it by then is one the network does not reach. */
export const MIRROR_REACH_MS = 2_500;

type Tag = "link" | "script";

/**
 * Starts the page from the mirror or from its own copy. `enforced` tells whether the browser enforces the import map's
 * integrity; `stallMs` is how long startup may go without one more of its mirror files arriving.
 */
export function loadAssets(config: AssetConfig, enforced: Promise<boolean>, stallMs: number): void {
  const { base, integrity, wasmSizes = {} } = config;
  // Retry a different mirror or build even in this tab. Custom mirrors may keep the same base across releases.
  const entry = JSON.stringify([base, config.entryScript, config.entryStyle]);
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

  function loadMirror() {
    const style = add("link", { rel: "stylesheet", ...mirrored(config.entryStyle) });
    const unreachable = setTimeout(leave, MIRROR_REACH_MS);
    // The stylesheet chooses the origin. A competing entry download can
    // push it past the deadline and then continue alongside the fallback.
    // Nothing from the mirror has run yet, so the page's own copy takes over in place.
    function leave() {
      clearTimeout(unreachable);
      style.onload = style.onerror = null;
      style.remove();
      rememberMirrorFailure(entry);
      loadOwn(false);
    }
    style.onerror = leave;
    style.onload = () => {
      clearTimeout(unreachable);
      window.__PIIK_ASSETS__ = { base, integrity, wasmSizes, entry };
      watchMirror();
      for (const path of config.preloads) add("link", { rel: "modulepreload", ...mirrored(path) });
      const { href: src, ...verified } = mirrored(config.entryScript);
      // A refused entry has not run either; the mirror's stylesheet is the same file and stays.
      add("script", { type: "module", src, ...verified, onerror: () => {
        unwatch();
        rememberMirrorFailure(entry);
        loadOwn(true);
      } });
    };
  }

  // A page on loopback is the App's own window or a test, which its own server serves fastest.
  const own = !mirrorUsable(entry) || location.pathname === "/app" || location.pathname === "/app/"
    || loopback(location.hostname) && !loopback(new URL(base).hostname);
  if (own) loadOwn(false);
  else void enforced.then(yes => yes ? loadMirror() : loadOwn(false));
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
