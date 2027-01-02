import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { checkWasmBuildPaths } from "../../scripts/channel-web-artifact.mjs";
import { packageCompiler } from "../../scripts/packaged-build.mjs";

const root = import.meta.dirname;
// Resolve a relative override from the caller before running Cargo in the crate.
const target = resolve(process.env.CARGO_TARGET_DIR ?? resolve(root, "target"));

async function build(name, directory, features) {
  const compiler = packageCompiler(resolve(root, "../.."), directory, "wasm32-unknown-unknown", process.env, root);
  const cargo = spawn("cargo", ["+1.91.0", "build", "--locked", "--lib", "--target-dir", directory,
    "--target", "wasm32-unknown-unknown", "--release", "--message-format=json-render-diagnostics", ...features, ...compiler.args],
    { cwd: root, env: compiler.env, stdio: ["inherit", "pipe", "inherit"], windowsHide: true });
  let artifact;
  createInterface({ input: cargo.stdout }).on("line", line => {
    let message;
    try { message = JSON.parse(line); }
    catch { console.log(line); return; }
    if (message.reason === "compiler-artifact" && message.target.name === "piik_browser") artifact = message;
  });
  const [status] = await once(cargo, "close");
  if (status !== 0) process.exit(status ?? 1);
  const wasm = artifact?.filenames.find(file => file.endsWith(".wasm"));
  if (!wasm) throw new Error(`Missing WASM artifact for ${name}`);
  console.log(`${name} fresh=${artifact.fresh} ${wasm}`);
  const result = spawnSync(process.env.WASM_BINDGEN ?? "wasm-bindgen", ["--target", "web", "--out-dir",
    resolve(root, "pkg"), "--out-name", name, wasm], { stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  const bytes = readFileSync(resolve(root, "pkg", name + "_bg.wasm"));
  compiler.check(bytes);
  checkWasmBuildPaths(bytes);
}

// Cargo uses the same cdylib filename for both feature sets. Keep their outputs and fingerprints separate.
await build("piik_browser", target, []);
await build("piik_writer", resolve(target, "writer"), ["--features", "writer"]);
