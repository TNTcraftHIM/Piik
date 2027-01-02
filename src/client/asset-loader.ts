// The external shell runs this inline after the independent recovery panel. A mirror is
// eligible only when the browser enforces the import map's integrity for the whole graph.
import { mirrorUsable, rememberMirrorFailure, retryFromOrigin } from "./lib/verified-asset";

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

export function loadAssets(config: AssetConfig, enforced: Promise<boolean>): void {
  const { base, entryStyle, entryScript, integrity, wasmSizes = {} } = config;
  // Older servers supply no opaque key. Keep their fallback local to this tab.
  const entry = config.mirrorKey ?? JSON.stringify([base, entryScript, entryStyle]);
  window.__piikBooting = true;
  window.__piikBootReady = () => {
    window.__piikBooting = false;
    delete window.__piikRetryEntry;
  };

  // Preload modules alongside CSS. Only the script tag executes them, after CSS is ready.
  // Before that point a refused mirror file can safely switch to the local copy in place.
  function load(mirror: boolean, styled = false) {
    const asset = (path: string) => mirror
      ? { href: base + path, crossOrigin: "anonymous", referrerPolicy: "no-referrer" as const, integrity: integrity[path] }
      : { href: path };
    const add = <K extends "link" | "script">(tag: K, props: Partial<HTMLElementTagNameMap[K]>) =>
      document.head.appendChild(Object.assign(document.createElement(tag), props));
    const failed = () => {
      if (mirror) {
        if (!window.__PIIK_ASSETS__) return;
        rememberMirrorFailure(entry);
        load(false, styled);
      } else {
        window.__piikBootReady?.();
        window.__piikShowEntryFailure?.();
      }
    };
    const start = () => {
      if (mirror && !window.__PIIK_ASSETS__) return;
      styled = true;
      const { href: src, ...props } = asset(entryScript);
      add("script", { type: "module", src, ...props, onerror: failed });
    };

    if (mirror) {
      window.__PIIK_ASSETS__ = { base, integrity, wasmSizes, entry };
      window.__piikRetryEntry = () => {
        // Retire pending handlers before reload can trigger an error on a cancelled request.
        if (!window.__PIIK_ASSETS__) return;
        delete window.__PIIK_ASSETS__;
        retryFromOrigin();
      };
    } else {
      delete window.__PIIK_ASSETS__;
      delete window.__piikRetryEntry;
    }

    const style = styled ? undefined
      : add("link", { rel: "stylesheet", ...asset(entryStyle), onload: start, onerror: failed });
    const modules = new Set([entryScript, ...config.preloads]);
    if (styled) modules.delete(entryScript);
    for (const path of modules) {
      const hint = add("link", { rel: "modulepreload", ...asset(path) });
      // An unavailable entry can fail while CSS is still pending. Once the script
      // is inserted, only its own error may trigger an in-place fallback.
      if (mirror && path === entryScript) hint.onerror = () => {
        if (styled || !window.__PIIK_ASSETS__) return;
        style?.remove();
        failed();
      };
    }
    if (styled) start();
  }

  const own = location.pathname === "/app" || location.pathname === "/app/"
    || (loopback(location.hostname) && !loopback(new URL(base).hostname))
    || !integrity[entryStyle] || !integrity[entryScript] || !mirrorUsable(entry);
  if (own) load(false);
  else void enforced.then(yes => load(yes));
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
export function startAssetLoader(): void {
  const source = document.getElementById("piik-asset-config")?.textContent;
  if (!source) return;
  const config = JSON.parse(source) as AssetConfig;
  loadAssets(config, probeIntegrity(config.probe));
}
