import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';

/** The slowest mirror the page stays with. It delivered its first two files faster (MIRROR_REACH_MS in asset-loader.ts). */
const FLOOR_BITS_PER_SECOND = 400_000;
/** Round trips on a high-latency link, and parsing what has arrived, before the next file can start. */
const ALLOWANCE_MS = 3_000;

/** The server fills these in, each exactly once (crates/server/src/web.rs). */
export const IMPORT_MAP_PLACEHOLDER = '__PIIK_IMPORTMAP_JSON__';
export const CONFIG_PLACEHOLDER = '__PIIK_ASSET_CONFIG_JSON__';

/** Identify the one built tag for a manifest asset, preserving its original attributes. */
function entryTag(html, tag, attribute, path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`<${tag}\\b[^>]*\\s${attribute}="${escaped}"[^>]*>${tag === 'script' ? '</script>' : ''}\\s*`, 'g');
  const found = html.match(pattern) ?? [];
  if (found.length !== 1) throw new Error(`index.html has ${found.length} tags loading ${path}`);
  return found[0];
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
 * Both entry pages paint the independent loading state before waiting for styles.
 * The external page lets the loader choose which copy of the assets to use.
 * @param {string} output
 * @param {{ entryScript: string; entryStyle: string; preloads: readonly string[]; integrity: Record<string, string> }} manifest
 */
export function writeEntryShells(output, manifest) {
  const file = join(output, 'index.html');
  const built = readFileSync(file, 'utf8');
  const style = entryTag(built, 'link', 'href', manifest.entryStyle);
  const local = built.replace(style, '');
  let html = local.replace(entryTag(local, 'script', 'src', manifest.entryScript), '');
  for (const path of manifest.preloads) html = html.replace(entryTag(html, 'link', 'href', path), '');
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
  // Keep the deferred module and preloads in the head. A head stylesheet would also
  // hold back the inline body script that offers recovery when the network stalls.
  writeFileSync(file, local.replace('</body>', () => style + '</body>'));
  writeFileSync(join(output, 'index.external.html'), html);
}
