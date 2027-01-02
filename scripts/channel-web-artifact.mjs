import assert from "node:assert/strict";
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { fileRecords, compareFileRecords } from "./package-files.mjs";
import { webSourceAssets } from "./container-web-identity.mjs";

// A build receipt uses the same identity and file records as release packaging.
// It stays beside the Web tree, so it does not become another served resource.
const receiptPath = directory => `${resolve(directory)}.build.json`;

/** Rust embeds source locations in WASM data, mixed with arbitrary binary bytes.
 *  A path may follow a length byte. Leave relative names and remapped /piik roots alone. */
export function checkWasmBuildPaths(bytes) {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1").replaceAll("\\", "/");
  const drive = /[A-Za-z]:\/[^/:\x00-\x1f]+(?:\/|\.rs\b)/;
  const home = /(?:^|[^\w./:-]|[\x00-\x1f].)\/(?:(?:Users|home)\/[^/\x00-\x1f]+|root\/\.(?:cargo|rustup))\//;
  const source = /(?:^|[^\w./:-]|[\x00-\x1f].)\/(?!piik\/(?:src|cargo|home|out)\/)(?:[^\x00-\x1f]{1,1024}\/)?(?:registry\/src|crates\/(?:browser|core)\/src)\//;
  if (drive.test(text) || home.test(text) || source.test(text))
    throw new Error("WebAssembly contains a local build path");
}

// New packages must check reused bytes too. Leave offline checks of older packages unchanged.
function checkWasmOutput(directory, paths) {
  const wasm = new Set(paths.filter(file => file.endsWith(".wasm")));
  for (const file of paths) {
    if (file.endsWith(".wasm.br") && !wasm.has(file.slice(0, -3)))
      throw new Error("Orphan WebAssembly Brotli file");
  }
  for (const file of wasm) {
    const path = join(directory, file);
    const bytes = readFileSync(path);
    checkWasmBuildPaths(bytes);
    if (existsSync(path + ".br")) {
      const compressed = readFileSync(path + ".br");
      let decoded;
      try { decoded = brotliDecompressSync(compressed, { info: true, maxOutputLength: bytes.length }); }
      catch { throw new Error("Invalid WebAssembly Brotli file"); }
      assert.ok(decoded.engine.bytesWritten === compressed.length && bytes.equals(decoded.buffer), "WebAssembly Brotli content mismatch");
    }
  }
}

// Existing packages can predate the split. Enforce both roles when issuing
// a new Vite receipt, and always check the roles declared by a shipped build.
export function checkWebWasm(directory, paths, newBuild = false) {
  const files = paths.filter(path => path.endsWith(".wasm"));
  assert.ok(files.length, "Built Web has no Rust/WASM adapter");
  for (const file of files) {
    const header = readFileSync(join(directory, file)).subarray(0, 4);
    assert.ok(header.equals(Buffer.from([0, 97, 115, 109])), `Invalid Rust/WASM adapter: ${file}`);
  }
  const manifest = join(directory, "vite-manifest.json");
  const entries = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : {};
  const split = entries["crates/browser/pkg/piik_writer_bg.wasm"] ||
    files.some(file => file.startsWith("assets/piik_writer_bg-")) ||
    (newBuild && Object.values(entries).some(entry => entry.isEntry || entry.file?.endsWith(".wasm")));
  const roles = { piik_browser_bg: "verify_conversation", piik_writer_bg: "roomhost_new" };
  for (const [role, required] of Object.entries(roles)) {
    const entry = entries[`crates/browser/pkg/${role}.wasm`];
    if (!split && !entry) continue;
    const name = new RegExp(`^assets/${role}-[A-Za-z0-9_-]+[.]wasm$`);
    assert.ok(files.includes(entry?.file) && name.test(entry.file),
      `Missing WebAssembly adapter: ${role}`);
    if (newBuild) {
      const module = new WebAssembly.Module(readFileSync(join(directory, entry.file)));
      const markers = WebAssembly.Module.exports(module)
        .filter(item => item.kind === "function" && Object.values(roles).includes(item.name));
      assert.ok(markers.length === 1 && markers[0].name === required,
        `Expected ${required} as the sole role marker in ${entry.file}`);
    }
  }
  return files;
}

function checkEntry(directory, records, revision, newBuild = false) {
  const paths = new Set(records.map(record => record.path));
  const html = readFileSync(join(directory, "index.html"), "utf8");
  for (const tag of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const value = tag[0].match(/\b(?:src|href)=["']([^"']+)["']/i)?.[1];
    if (!value) continue;
    const asset = new URL(value, "http://piik.invalid/");
    if (asset.origin === "http://piik.invalid")
      assert.ok(paths.has(decodeURIComponent(asset.pathname).slice(1)), `Built Web linked asset is missing: ${value}`);
  }
  assert.ok(webSourceAssets(html).some(asset => readFileSync(join(directory, asset.slice(1)), "utf8").includes(revision)),
    "Web and runtime must have the same source identity");
  const files = [...paths];
  checkWasmOutput(directory, files);
  checkWebWasm(directory, files, newBuild);
  assert.ok(records.some(record => record.path === "third-party-licenses.txt" && record.size > 0),
    "Built Web third-party notices are missing");
}

export function recordChannelWeb(directory, { version, revision }) {
  const files = fileRecords(directory);
  checkEntry(directory, files, revision, true);
  writeFileSync(receiptPath(directory), `${JSON.stringify({ version, revision, files }, null, 2)}\n`);
}

function readReceipt(directory, { version, revision }) {
  const receipt = JSON.parse(readFileSync(receiptPath(directory), "utf8"));
  assert.ok(receipt.version === version && receipt.revision === revision, "Shared Web build identity mismatch");
  assert.ok(Array.isArray(receipt.files) && receipt.files.every(file => file && typeof file.path === "string" &&
    Number.isSafeInteger(file.size) && file.size >= 0 && /^[a-f0-9]{64}$/.test(file.sha256)), "Invalid shared Web file inventory");
  return receipt;
}

function checkReceipt(directory, receipt) {
  compareFileRecords(receipt.files, fileRecords(directory));
  checkEntry(directory, receipt.files, receipt.revision);
}

/** Reuse exact bytes; a missing or mismatched receipt never triggers a build. */
export function verifyChannelWeb(directory, identity) {
  directory = resolve(directory);
  checkReceipt(directory, readReceipt(directory, identity));
  return directory;
}

/** Verify reused Web against the receipt read before copying into the package. */
export function copyChannelWeb(directory, staged, identity) {
  const receipt = identity && readReceipt(directory, identity);
  cpSync(directory, staged, { recursive: true });
  if (receipt) checkReceipt(staged, receipt);
  else checkWasmOutput(staged, readdirSync(staged, { recursive: true }));
}
