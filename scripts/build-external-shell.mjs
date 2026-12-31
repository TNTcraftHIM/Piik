import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';

/** The slowest link the mirror must still serve whole: a weak phone connection. */
const FLOOR_BITS_PER_SECOND = 150_000;
/** Round trips on a high-latency link, and parsing what has arrived, before the next file can start. */
const ALLOWANCE_MS = 3_000;

/** The server fills these in, each exactly once (crates/server/src/web.rs). */
export const IMPORT_MAP_PLACEHOLDER = '__PIIK_IMPORTMAP_JSON__';
export const CONFIG_PLACEHOLDER = '__PIIK_ASSET_CONFIG_JSON__';

/** Removes the one tag of the built index.html that loads `path`; the loader adds it from the chosen source. */
function removeTag(html, tag, attribute, path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`<${tag}\\b[^>]*\\s${attribute}="${escaped}"[^>]*>${tag === 'script' ? '</script>' : ''}\\s*`, 'g');
  const found = html.match(pattern)?.length ?? 0;
  if (found !== 1) throw new Error(`index.html has ${found} tags loading ${path}`);
  return html.replace(pattern, '');
}

/**
 * How long startup may go without one more of its mirror files arriving: the largest script the mirror serves,
 * compressed as gzip (what a mirror without Brotli sends), at the floor rate, plus the allowance.
 * @param {string} output @param {{ integrity: Record<string, string> }} manifest
 */
export function mirrorStallMs(output, manifest) {
  let largest = 0;
  for (const path of Object.keys(manifest.integrity)) {
    if (!path.endsWith('.js')) continue;
    largest = Math.max(largest, gzipSync(readFileSync(join(output, path)), { level: 9 }).length);
  }
  return ALLOWANCE_MS + Math.ceil(largest * 8 * 1000 / FLOOR_BITS_PER_SECOND);
}

/**
 * Writes index.external.html, the page a server with an asset mirror serves: the built index.html without its entry
 * tags, and in their place the import map and configuration for the server to fill in and the loader
 * (src/client/asset-loader.ts) that reads them.
 * @param {string} output
 * @param {{ entryScript: string; entryStyle: string; preloads: readonly string[]; integrity: Record<string, string> }} manifest
 */
export function writeExternalShell(output, manifest) {
  let html = readFileSync(join(output, 'index.html'), 'utf8');
  html = removeTag(html, 'script', 'src', manifest.entryScript);
  html = removeTag(html, 'link', 'href', manifest.entryStyle);
  for (const path of manifest.preloads) html = removeTag(html, 'link', 'href', path);
  const loader = buildSync({
    stdin: {
      contents: `import { startAssetLoader } from "./asset-loader"; startAssetLoader(${mirrorStallMs(output, manifest)});`,
      resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)),
      loader: 'ts',
    },
    bundle: true, format: 'iife', minify: true, write: false,
  }).outputFiles[0].text.trim();
  if (/<\/script|<!--/i.test(loader)) throw new Error('The asset loader cannot be inlined as written');
  const close = html.indexOf('</head>');
  if (close < 0 || html.indexOf('</head>', close + 1) >= 0) throw new Error('index.html needs exactly one </head>');
  html = `${html.slice(0, close)}<script type="importmap">${IMPORT_MAP_PLACEHOLDER}</script>`
    + `<script type="application/json" id="piik-asset-config">${CONFIG_PLACEHOLDER}</script>`
    + html.slice(close);
  // Dynamically inserted modules can run as soon as they load. Start after
  // the root and the independent failure panel, even when HTML is streamed.
  const body = html.indexOf('</body>');
  if (body < 0 || html.indexOf('</body>', body + 1) >= 0) throw new Error('index.html needs exactly one </body>');
  html = `${html.slice(0, body)}<script>${loader}</script>${html.slice(body)}`;
  for (const placeholder of [IMPORT_MAP_PLACEHOLDER, CONFIG_PLACEHOLDER]) {
    if (html.split(placeholder).length !== 2) throw new Error(`index.external.html must hold ${placeholder} once`);
  }
  writeFileSync(join(output, 'index.external.html'), html);
}
