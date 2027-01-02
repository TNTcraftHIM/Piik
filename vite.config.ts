import react from "@vitejs/plugin-react";
import { productVersionDefine } from "./scripts/release-version.mjs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { buildFilmControls } from "./scripts/build-film-controls.mjs";

// Keep the repository root available for the shared UI previews, website and film.
// The Rust domain owns signaling and health; Vite serves the frontend.
const server = `http://127.0.0.1:${process.env.PIIK_PORT ?? 8791}`;

// Group static dependencies, leaving the dynamic entry modules themselves to Rolldown.
// Start at the HTML so Vite's preload polyfill stays in the same file as the bootstrap.
type ModuleReader = (id: string) => { importedIds: readonly string[] } | null;
let homes: Map<string, string> | undefined;
function pageChunk(id: string, build: { getModuleInfo: ModuleReader }): string | null {
  if (!homes) {
    const graph = (file: string, dependenciesOnly = false) => {
      const root = fileURLToPath(new URL(file, import.meta.url)).replaceAll("\\", "/");
      const modules = new Set([root]);
      for (const module of modules) {
        for (const next of build.getModuleInfo(module)?.importedIds ?? []) modules.add(next);
      }
      if (dependenciesOnly) modules.delete(root);
      return modules;
    };
    const channel = graph("./src/client/pages/ChannelPage.tsx", true);
    const launcher = graph("./src/client/pages/AppLauncherPage.tsx");
    const runtime = graph("./crates/browser/src/room-host.ts");
    homes = new Map();
    for (const module of channel) {
      // The room runtime starts alongside the channel and must not depend on its UI.
      if (!runtime.has(module)) homes.set(module, launcher.has(module) ? "shared" : "channel");
    }
    for (const module of graph("./index.html")) homes.set(module, "index");
  }
  return homes.get(id) ?? null;
}

export default defineConfig({
  define: productVersionDefine(process.env.PIIK_BUILD_VERSION),
  plugins: [react(), {
    name: "film-controls",
    apply: "serve",
    configureServer(vite) {
      vite.middlewares.use((request, _response, next) => {
        if (request.url?.startsWith("/site/films/external/") && /\.css(?:\?|$)/.test(request.url)) {
          const url = new URL(request.url, "http://localhost");
          if (url.pathname === "/site/films/external/engine/brand-mark.css") {
            url.pathname = "/src/client/components/living/brand-mark.css";
          }
          // The film fetches stylesheet text for its shadow root.
          url.searchParams.set("direct", "");
          request.url = url.pathname + url.search;
        }
        next();
      });
    },
    resolveId(source, importer) {
      if (source === "./playback-controls.js" &&
          importer?.replaceAll("\\", "/").endsWith("/site/films/external/engine/player.js")) {
        return "\0piik-film-controls";
      }
    },
    async load(id) {
      if (id === "\0piik-film-controls") return (await buildFilmControls()).toString("utf8");
    },
  }],
  // Local build output includes Browser profiles, not application entries.
  optimizeDeps: { entries: ["index.html", "site/**/*.html"] },
  experimental: {
    renderBuiltUrl(filename, { hostType }) {
      if (hostType === "html") return `/${filename}`;
      const path = JSON.stringify(`/${filename}`);
      // The mirror carries the build's scripts and WebAssembly (scripts/stage-app-assets.mjs). The import map's
      // integrity covers scripts only, so stylesheets and every other file stay on the page's own origin.
      return { runtime: /\.(?:js|wasm)$/.test(filename)
        ? `(globalThis.__PIIK_ASSETS__?.base ?? "") + ${path}` : `new URL(${path}, location.origin).href` };
    },
  },
  build: {
    manifest: "vite-manifest.json",
    rolldownOptions: { output: { codeSplitting: { includeDependenciesRecursively: false, groups: [{ name: pageChunk, debugName: "pages" }] } } },
    outDir: "build/channel-web",
    emptyOutDir: true,
  },
  server: {
    // host: true keeps the documented LAN-phone workflow reachable.
    host: true,
    port: 8787,
    strictPort: true,
    watch: { ignored: ["**/build/**", "**/target/**"] },
    proxy: {
      "^/channel(?:/|$)": { target: server, ws: true },
      "/healthz": { target: server },
    },
  },
});
