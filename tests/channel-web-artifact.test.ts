import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { checkWasmBuildPaths, checkWebWasm, copyChannelWeb, recordChannelWeb, verifyChannelWeb } from "../scripts/channel-web-artifact.mjs";
import { fileRecords } from "../scripts/package-files.mjs";
import { buildWeb } from "../scripts/build-web.mjs";

const build = vi.hoisted(() => ({ calls: [] as string[][], source: "clean" }));
vi.mock("../scripts/package-licenses.mjs", () => ({ writeChannelWebLicenseNotices: () => undefined }));
vi.mock("node:child_process", () => ({
  execFileSync: (_command: string, args: string[], options: { cwd: string }) => {
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return options.cwd;
    if (args[0] === "rev-parse") return "a".repeat(40);
    if (args[0] === "status") return build.source === "dirty" || build.source === "changed" && build.calls.length ? " M source.ts\n" : "";
    throw new Error("Unexpected Git command");
  },
  spawnSync: (_command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
    expect(options.env).toMatchObject({
      PIIK_BUILD_VERSION: identity.version, PIIK_BUILD_REVISION: identity.revision,
      VITE_PIIK_REVISION: identity.revision,
    });
    build.calls.push(args);
    if (args.includes("build")) {
      const entry = "src/client/waiting-game/shell.ts";
      mkdirSync(join(options.cwd, "src/client/waiting-game"), { recursive: true });
      writeFileSync(join(options.cwd, entry), 'export const game = "waiting";');
      webFixture(join(options.cwd, "build/channel-web"), options.env.VITE_PIIK_REVISION!, `<script>window.loadGame = "/${entry}"</script>`);
    }
    if (args[0] === join(options.cwd, "site", "docs", "build.mjs")) {
      mkdirSync(args[1], { recursive: true });
      writeFileSync(join(args[1], "sharing.html"), "<h1>Sharing</h1>");
    }
    return { status: 0 };
  },
}));

const identity = { version: "v3.0.0-beta.31", revision: "a".repeat(40) };
function webFixture(directory: string, revision = identity.revision, body = "") {
  mkdirSync(join(directory, "assets"), { recursive: true });
  writeFileSync(join(directory, "index.html"), '<!doctype html><html><head><script src="/assets/index-current.js"></script><link rel="modulepreload" href="/assets/shared.js"><link rel="stylesheet" href="/assets/theme.css"><link rel="icon" href="/favicon.svg"></head><body>' + body + '</body></html>');
  writeFileSync(join(directory, "vite-manifest.json"), JSON.stringify({
    "index.html": { file: "assets/index-current.js", css: ["assets/theme.css"] },
  }));
  writeFileSync(join(directory, "assets/config.js"), "export{};");
  writeFileSync(join(directory, "assets/voice-gate-worklet-12345678.js"), "export{};");
  writeFileSync(join(directory, "assets/index-current.js"), "export{};");
  writeFileSync(join(directory, "assets/shared.js"), 'const revision="' + revision + '"');
  writeFileSync(join(directory, "assets/theme.css"), "body{color:black}");
  writeFileSync(join(directory, "assets/runtime.wasm"), Buffer.from([0, 97, 115, 109]));
  writeFileSync(join(directory, "favicon.svg"), "<svg></svg>");
  writeFileSync(join(directory, "third-party-licenses.txt"), "Fixture notices");
  for (let index = 0; index < 40; index++) writeFileSync(join(directory, `assets/file-${index}.js.br`), `compressed fixture ${index}`);
}

it.each(["exact", "version", "revision", "missing-file", "changed-bytes", "extra-file", "missing-linked", "no-receipt"] as const)(
  "requires the complete shared Web artifact (%s)", scenario => {
    const root = mkdtempSync(join(tmpdir(), "piik-shared-web-")), directory = join(root, "web");
    try {
      webFixture(directory); recordChannelWeb(directory, identity);
      const receipt = JSON.parse(readFileSync(`${directory}.build.json`, "utf8"));
      expect(receipt.files).toEqual(fileRecords(directory));
      expect(receipt.files).toContainEqual(expect.objectContaining({ path: "assets/voice-gate-worklet-12345678.js" }));
      expect(receipt).not.toHaveProperty("schema");
      expect(readdirSync(directory)).not.toContain("build.json");
      if (scenario === "missing-file") rmSync(join(directory, "assets/file-39.js.br"));
      if (scenario === "changed-bytes") writeFileSync(join(directory, "assets/file-39.js.br"), "changed fixture");
      if (scenario === "extra-file") writeFileSync(join(directory, "extra.txt"), "extra");
      if (scenario === "no-receipt") rmSync(`${directory}.build.json`);
      if (scenario === "missing-linked") {
        rmSync(join(directory, "assets/theme.css"));
        writeFileSync(`${directory}.build.json`, JSON.stringify({ ...receipt, files: fileRecords(directory) }));
      }
      const expected = { ...identity, ...(scenario === "version" ? { version: "v3.0.0-beta.32" } : {}),
        ...(scenario === "revision" ? { revision: "b".repeat(40) } : {}) };
      const input = () => verifyChannelWeb(directory, expected);
      if (scenario === "exact") expect(input()).toBe(directory);
      else expect(input).toThrow(scenario === "version" || scenario === "revision" ? "identity mismatch"
        : scenario === "missing-linked" ? "linked asset is missing" : scenario === "no-receipt" ? "ENOENT" : "differs");
    } finally { rmSync(root, { recursive: true, force: true }); }
  },
);

it("records final compressed output after the ordinary builder completes", () => {
  const root = mkdtempSync(join(tmpdir(), "piik-built-web-"));
  build.calls = []; build.source = "clean";
  try {
    const output = buildWeb(root, identity);
    expect(build.calls).toHaveLength(3);
    expect(build.calls[0][0]).toBe(join(root, "crates", "browser", "build.mjs"));
    expect(build.calls[1]).toContain("build");
    expect(build.calls[2]).toEqual([join(root, "site", "docs", "build.mjs"), join(output, "docs")]);
    expect(verifyChannelWeb(output, identity)).toBe(output);
    const paths = JSON.parse(readFileSync(`${output}.build.json`, "utf8")).files.map((file: { path: string }) => file.path);
    expect(paths).toContain("docs/sharing.html");
    expect(paths).toContain("asset-integrity.json");
    const chunks = JSON.parse(readFileSync(join(output, "vite-manifest.json"), "utf8"));
    const game = paths.find((path: string) => /^assets\/waiting-game-[\w-]+\.js$/.test(path));
    expect(game).toBeDefined();
    expect(chunks[game].file).toBe(game);
    expect(paths).toContain(game + ".br");
    expect(JSON.parse(readFileSync(join(output, "asset-integrity.json"), "utf8")).integrity["/" + game]).toMatch(/^sha384-/);
    expect(chunks["assets/voice-gate-worklet-12345678.js"].file).toBe("assets/voice-gate-worklet-12345678.js");
    expect(chunks["index.html"].css).toEqual(["assets/theme.css"]);
    expect(chunks["assets/config.js"]).toBeUndefined();
    expect(paths).toContain("index.external.html");
    expect(paths).toContain("assets/runtime.wasm.br");
    expect(paths).toContain("assets/shared.js.br");
    expect(paths.some((path: string) => path.endsWith(".gz"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each(["dirty", "changed"])("keeps developer output but no reusable receipt when source is %s", scenario => {
  const root = mkdtempSync(join(tmpdir(), "piik-dirty-web-"));
  build.calls = []; build.source = scenario;
  try {
    mkdirSync(join(root, "build"));
    writeFileSync(join(root, "build/channel-web.build.json"), "obsolete receipt");
    const output = buildWeb(root, identity);
    expect(readFileSync(join(output, "index.html"), "utf8")).toContain("index-current.js");
    expect(() => verifyChannelWeb(output, identity)).toThrow("ENOENT");
  } finally { build.source = "clean"; rmSync(root, { recursive: true, force: true }); }
});

it("does not record a broken Web entry or borrow identity from an orphan script", () => {
  const root = mkdtempSync(join(tmpdir(), "piik-web-entry-"));
  try {
    webFixture(root, "b".repeat(40));
    writeFileSync(join(root, "assets/orphan.js"), identity.revision);
    expect(() => recordChannelWeb(root, identity)).toThrow("same source identity");
    writeFileSync(join(root, "assets/shared.js"), identity.revision);
    rmSync(join(root, "assets/shared.js"));
    expect(() => recordChannelWeb(root, identity)).toThrow("linked asset is missing");
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.build.json`, { force: true }); }
});

// (module (func (export "name"))) with a single short ASCII export.
function wasmFunction(name: string) {
  return Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 0x60, 0, 0, // type () -> ()
    3, 2, 1, 0, // one function of type 0
    7, name.length + 4, 1, name.length, ...Buffer.from(name), 0, 0, // export function 0
    10, 4, 1, 2, 0, 0x0b, // empty function body
  ]);
}

it.each([
  "C:\\Users\\fixture name\\.cargo\\config.toml",
  "d:/shared/fixture/crates/browser/src/lib.rs",
  "/Users/fixture/Library/toolchain",
  "/home/fixture/.rustup/toolchains",
  "/root/.cargo/registry/src/index.example-1234/dep/src/lib.rs",
  "/cache/fixture/registry/src/index.example-1234/dep/src/lib.rs",
  "/work/fixture/checkout/crates/core/src/channel.rs",
  "/mnt/fixture/checkout/crates/browser/src/lib.rs",
])("rejects a host path in WASM without echoing it (%#)", path => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0]), Buffer.from(path), Buffer.from([0, 0xfe])]);
  expect(() => checkWasmBuildPaths(bytes)).toThrow(/^WebAssembly contains a local build path$/);
  // The export name length can itself be a printable byte.
  expect(() => checkWasmBuildPaths(wasmFunction(path))).toThrow(/local build path/);
});

it("allows portable sources, relative names, URLs and ordinary text", () => {
  const slice = Buffer.from("/Users/fixture/src/ok").subarray(-2);
  expect(() => checkWasmBuildPaths(slice)).not.toThrow();
  for (const text of [
    "/piik/src/crates/core/src/channel.rs", "/piik/cargo/registry/src/index.example-1234/dep/src/lib.rs",
    "/piik/home/.cargo/registry/src/index.example-1234/dep/src/lib.rs", "/piik/out/wasm32-unknown-unknown/release/build",
    "/rustc/012345/library/core/src/panicking.rs", "crates/browser/src/lib.rs", "https://example.org/home/fixture/help",
    "https://example.org/users/guest", "no users/home directory", "registry/src", "C:relative", "https://example.org/crates/core/src/help", "a:/",
    "https://example.org/registry/src/index.html", "../crates/core/src/lib.rs",
    "https://example.org/root/.cargo/registry/src/example",
  ]) expect(() => checkWasmBuildPaths(Buffer.from(text))).not.toThrow();
});

it.each(["raw", "different", "broken", "trailing", "orphan", "same", "absent"] as const)(
  "checks WASM before issuing or repackaging a receipt (%s)", scenario => {
    const root = mkdtempSync(join(tmpdir(), "piik-paths-")), web = join(root, "web");
    try {
      webFixture(web);
      const file = join(web, "assets/runtime.wasm");
      const clean = wasmFunction("safe");
      const leaked = wasmFunction("/home/fixture/src/main.rs");
      writeFileSync(file, scenario === "raw" ? leaked : clean);
      if (scenario === "same") writeFileSync(file + ".br", brotliCompressSync(clean));
      if (scenario === "different") writeFileSync(file + ".br", brotliCompressSync(wasmFunction("else")));
      if (scenario === "broken") writeFileSync(file + ".br", "invalid");
      if (scenario === "trailing") writeFileSync(file + ".br", Buffer.concat([brotliCompressSync(clean), leaked]));
      if (scenario === "orphan") writeFileSync(join(web, "assets/extra.wasm.br"), brotliCompressSync(leaked));
      const record = () => recordChannelWeb(web, identity);
      if (scenario === "same" || scenario === "absent") {
        record();
        expect(verifyChannelWeb(web, identity)).toBe(web);
        return;
      }
      const message = scenario === "raw" ? /local build path/ : /Brotli/;
      expect(record).toThrow(message);
      // An inventory can describe a pre-check build exactly. It cannot authorize a new package.
      const files = fileRecords(web);
      writeFileSync(web + ".build.json", JSON.stringify({ ...identity, files }));
      expect(() => verifyChannelWeb(web, identity)).toThrow(message);
      expect(() => copyChannelWeb(web, join(root, "reused"), identity)).toThrow(message);
      expect(() => copyChannelWeb(web, join(root, "fresh"), undefined)).toThrow(message);
      expect(checkWebWasm(web, files.map((file: { path: string }) => file.path))).toEqual(["assets/runtime.wasm"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

it("requires both Piik roles in new Vite output, even with other valid WASM", () => {
  const root = mkdtempSync(join(tmpdir(), "piik-web-roles-"));
  try {
    webFixture(root);
    const guest = "assets/piik_browser_bg-a1234567.wasm";
    const writer = "assets/piik_writer_bg-b1234567.wasm";
    const manifest = {
      "crates/browser/pkg/piik_browser_bg.wasm": { file: guest },
    };
    const save = (entries: object) => writeFileSync(join(root, "vite-manifest.json"), JSON.stringify(entries));
    const record = () => recordChannelWeb(root, identity);
    const magic = Buffer.from([0, 97, 115, 109]);
    const guestBytes = wasmFunction("verify_conversation");
    const writerBytes = wasmFunction("roomhost_new");
    writeFileSync(join(root, guest), guestBytes);
    save(manifest);
    // Previously issued single-adapter receipts remain reusable.
    writeFileSync(`${root}.build.json`, JSON.stringify({ ...identity, files: fileRecords(root) }));
    expect(verifyChannelWeb(root, identity)).toBe(root);
    expect(record).toThrow("piik_writer_bg");
    save({ ...manifest, "crates/browser/pkg/piik_writer_bg.wasm": { file: guest } });
    expect(record).toThrow("piik_writer_bg");
    save({ ...manifest, "crates/browser/pkg/piik_writer_bg.wasm": { file: writer } });
    expect(record).toThrow("piik_writer_bg");
    writeFileSync(join(root, writer), magic);
    rmSync(join(root, guest));
    expect(record).toThrow("piik_browser_bg");
    writeFileSync(join(root, guest), magic);
    writeFileSync(join(root, "assets/runtime.wasm"), "invalid");
    expect(record).toThrow("runtime.wasm");
    writeFileSync(join(root, "assets/runtime.wasm"), magic);
    expect(record).toThrow(WebAssembly.CompileError);
    writeFileSync(join(root, guest), writerBytes);
    writeFileSync(join(root, writer), guestBytes);
    expect(record).toThrow("verify_conversation");
    writeFileSync(join(root, guest), guestBytes);
    expect(record).toThrow("roomhost_new");
    writeFileSync(join(root, writer), writerBytes);
    record();
    expect(verifyChannelWeb(root, identity)).toBe(root);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(`${root}.build.json`, { force: true }); }
});
