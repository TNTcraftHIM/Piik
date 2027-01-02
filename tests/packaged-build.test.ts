import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { packageCompiler } from "../scripts/packaged-build.mjs";

const root = resolve("/fixture/source tree");
const target = resolve("/fixture/build output");
const env = { CARGO_HOME: "../../../dependency cache" };
const cwd = join(root, "crates", "browser");
const wasm = "wasm32-unknown-unknown";

it("adds target-only Cargo flags without replacing the platform settings or changing the caller", () => {
  const input = Object.freeze({ ...env, CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: "-C opt-level=s" });
  const build = packageCompiler(root, target, wasm, input, cwd);
  expect(build.env).toMatchObject(input);
  expect(build.env.CARGO_ENCODED_RUSTFLAGS).toBeUndefined();
  expect(build.env.RUSTFLAGS).toBeUndefined();
  const config = build.args.find(arg => arg.includes(wasm) && arg.includes("rustflags"));
  expect(build.args.some(arg => arg === "--config" || arg.startsWith("--config="))).toBe(true);
  expect(config).toContain("--remap-path-prefix");
  expect(config).toContain("source tree");
  expect(config).toContain("build output");
  expect(config).toContain("dependency cache");
});

it.each([
  { flags: { RUSTFLAGS: "  -C   opt-level=s   " }, expected: ["-C", "opt-level=s"] },
  { flags: { RUSTFLAGS: "ignored", CARGO_ENCODED_RUSTFLAGS: "-L\x1fpath with spaces" }, expected: ["-L", "path with spaces"] },
  { flags: { RUSTFLAGS: "ignored", CARGO_ENCODED_RUSTFLAGS: "" }, expected: [] },
])("preserves Cargo flag precedence and argument boundaries ($expected)", ({ flags, expected }) => {
  const input = Object.freeze({ ...env, ...flags });
  const build = packageCompiler(root, target, wasm, input, cwd);
  const args = build.env.CARGO_ENCODED_RUSTFLAGS!.split("\x1f");
  expect(args.slice(0, expected.length)).toEqual(expected);
  expect(args).not.toContain("ignored");
  expect(args).not.toContain("");
  expect(args.some(arg => arg.includes("--remap-path-prefix"))).toBe(true);
  expect(args.some(arg => arg.includes("source tree"))).toBe(true);
  expect(args.some(arg => arg.includes("dependency cache"))).toBe(true);
});

it("keeps the existing MSVC compiler options while remapping native sources", () => {
  const { env: out } = packageCompiler(root, target, "x86_64-pc-windows-msvc", { ...env, _CL_: "/DPROFILE=1" });
  expect(out._CL_).toContain("/DPROFILE=1");
  expect(out._CL_).toContain("/pathmap:");
  expect(out._CL_).toContain("/experimental:deterministic");
  expect(out._CL_).toContain("/FS");
  expect(out._CL_).toContain("source tree");
});

it.each(["x86_64-unknown-linux-gnu", "aarch64-linux-android"])("keeps C and C++ target options for %s", triple => {
  const key = triple.replaceAll("-", "_");
  const rust = `CARGO_TARGET_${key.toUpperCase()}_RUSTFLAGS`;
  const linker = "-C link-arg=-Wl,-z,max-page-size=16384";
  const input = Object.freeze({
    ...env, CFLAGS: "-DGLOBAL", [`CFLAGS_${key}`]: "-DONLY_C", [`CXXFLAGS_${key}`]: "-DONLY_CXX",
    [rust]: linker,
  });
  const { env: out } = packageCompiler(root, target, triple, input);
  expect(out.CFLAGS).toEqual(input.CFLAGS);
  expect(out[rust]).toBe(linker);
  for (const language of ["C", "CXX"]) {
    const flags = out[`${language}FLAGS_${key}`];
    expect(flags?.split(" ")).toContain(`-DONLY_${language}`);
    expect(flags).toContain("-ffile-prefix-map=");
    expect(flags).toContain("source tree");
  }
});

it("rejects embedded absolute paths, including unaligned UTF-16, without rejecting relative source names", () => {
  const { check } = packageCompiler("../..", "../../../build output", wasm, env, cwd);
  for (const dir of [root, target, homedir(), resolve(cwd, env.CARGO_HOME)]) {
    for (const name of new Set([join(dir, "src", "lib.rs"), dir.replaceAll("\\", "/") + "/src/lib.rs"])) {
      for (const encoding of ["utf8", "utf16le"] as const) {
        const bytes = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(name, encoding), Buffer.alloc(2)]);
        expect(() => check(bytes)).toThrow();
      }
    }
  }
  for (const relative of ["crates/browser/src/lib.rs", "source tree/src/main.rs", "registry/src/example/src/lib.rs"]) {
    expect(() => check(Buffer.from(relative))).not.toThrow();
  }
});
