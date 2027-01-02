import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import { buildSync } from 'esbuild';
import { writeChannelWebLicenseNotices } from './package-licenses.mjs';
import { buildVersion } from './release-version.mjs';
import { recordChannelWeb, verifyChannelWeb } from './channel-web-artifact.mjs';
import { writeEntryShells } from './build-external-shell.mjs';
import { assertCleanRevision } from './build-workspace.mjs';

export function verifyCheckoutWeb(root, directory) {
  const revision = assertCleanRevision(root);
  return verifyChannelWeb(directory, { version: buildVersion(root, revision), revision });
}

// The optional game can run while the entry is still missing. Keep it on the
// page's own origin, independent of the main module graph and the mirror.
export function buildWaitingGame(root, output) {
  const index = join(output, 'index.html');
  const html = readFileSync(index, 'utf8');
  const source = '/src/client/waiting-game/shell.ts';
  if (html.split(source).length !== 2) throw new Error('Expected one waiting game entry');
  const { outputFiles } = buildSync({
    entryPoints: [join(root, source)], outdir: join(output, 'assets'), entryNames: 'waiting-game-[hash]',
    bundle: true, format: 'esm', target: 'es2022', charset: 'utf8', minify: true, write: false,
  });
  if (outputFiles.length !== 1) throw new Error('The waiting game must be a single module');
  const [game] = outputFiles;
  const file = 'assets/' + basename(game.path);
  writeFileSync(game.path, game.contents);
  writeFileSync(index, html.replace(source, '/' + file));
  return file;
}

/** Writes build/channel-web/asset-integrity.json with SHA-384 SRI digests for hashed /assets/* files. */
export function writeAssetIntegrity(output, version) {
  const html = readFileSync(join(output, 'index.html'), 'utf8');
  const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)].map(match => match[0]);
  const linkTags = [...html.matchAll(/<link\b[^>]*>/gi)].map(match => match[0]);
  const attr = (tag, name) => tag.match(new RegExp(`\\b${name}=["']([^"']+)["']`, 'i'))?.[1];
  const entryScript = scriptTags
    .map(tag => attr(tag, 'src'))
    .find(src => src && /^\/assets\/[^/]+\.js$/.test(src));
  const entryStyle = linkTags
    .filter(tag => attr(tag, 'rel')?.toLowerCase() === 'stylesheet')
    .map(tag => attr(tag, 'href'))
    .find(href => href && /^\/assets\/[^/]+\.css$/.test(href));
  if (!entryScript || !entryStyle) throw new Error('Built index.html is missing entry script or stylesheet');
  const preloads = linkTags
    .filter(tag => attr(tag, 'rel')?.toLowerCase() === 'modulepreload')
    .map(tag => attr(tag, 'href'))
    .filter(href => Boolean(href && /^\/assets\/[^/]+\.js$/.test(href)));
  /** @type {Record<string, string>} */
  const integrity = {};
  /** @type {Record<string, number>} */
  const wasmSizes = {};
  const assetsDir = join(output, 'assets');
  const entries = readdirSync(assetsDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(js|css|wasm)$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const entry of entries) {
    const bytes = readFileSync(join(assetsDir, entry.name));
    const digest = createHash('sha384').update(bytes).digest('base64');
    const assetPath = `/assets/${entry.name}`;
    integrity[assetPath] = `sha384-${digest}`;
    if (entry.name.endsWith('.wasm')) wasmSizes[assetPath] = bytes.length;
  }
  if (!integrity[entryScript] || !integrity[entryStyle]) {
    throw new Error('Built asset-integrity.json is missing entry SRI hashes');
  }
  const manifest = { version, entryScript, entryStyle, preloads, integrity, wasmSizes };
  writeFileSync(join(output, 'asset-integrity.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** @param {string} root @param {{ version: string; revision: string; cargoTarget?: string }} options */
export function buildWeb(root, { version, revision, cargoTarget }) {
  const output = join(root, 'build', 'channel-web');
  rmSync(`${output}.build.json`, { force: true });
  let reusable = false;
  if (/^[a-f0-9]{40}$/.test(revision)) {
    try { assertCleanRevision(root, revision); reusable = true; } catch {}
  }
  const env = { ...process.env, RUSTUP_TOOLCHAIN: '1.91.0',
    PIIK_BUILD_VERSION: version, PIIK_BUILD_REVISION: revision,
    VITE_PIIK_REVISION: revision,
    ...(cargoTarget ? { CARGO_TARGET_DIR: cargoTarget } : {}) };
  writeChannelWebLicenseNotices(root, join(root, 'public', 'third-party-licenses.txt'));
  for (const args of [
    [join(root, 'crates', 'browser', 'build.mjs')],
    [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'],
    [join(root, 'site', 'docs', 'build.mjs'), join(output, 'docs')],
  ]) {
    const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Shared frontend build failed with exit code ${result.status}`);
  }
  const game = buildWaitingGame(root, output);
  const manifest = writeAssetIntegrity(output, version);
  // Include the independent game and Vite's unlisted ?worker&url outputs in the
  // cache list used by both the App and Server, without changing import edges.
  const cacheList = join(output, 'vite-manifest.json');
  const chunks = JSON.parse(readFileSync(cacheList, 'utf8'));
  chunks[game] = { file: game };
  const listed = new Set(Object.values(chunks).flatMap(chunk => [chunk.file, ...(chunk.assets ?? [])]));
  for (const path of Object.keys(manifest.integrity)) {
    if (!/^\/assets\/[\w.-]+-worklet-[\w-]{8}\.js$/.test(path)) continue;
    const file = path.slice(1);
    if (!listed.has(file)) chunks[file] ??= { file };
  }
  writeFileSync(cacheList, JSON.stringify(chunks, null, 2) + '\n');
  for (const entry of readdirSync(output, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(js|css|wasm)$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    writeFileSync(`${path}.br`, brotliCompressSync(readFileSync(path), {
      params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY },
    }));
  }
  writeEntryShells(output, manifest);
  if (reusable) {
    try { assertCleanRevision(root, revision); } catch { reusable = false; }
  }
  if (reusable) recordChannelWeb(output, { version, revision });
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  buildWeb(root, { version: buildVersion(root, revision), revision });
}
