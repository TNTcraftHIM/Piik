#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

// Use the caller's source tree, including when this script is invoked externally.
const root = realpathSync(process.cwd());
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? "build/rust-check");
const env = {
  ...process.env,
  RUSTUP_TOOLCHAIN: "1.91.0",
  CARGO_TARGET_DIR: target,
};

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root, env, stdio: "inherit", windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
}

function cargo(command, crate, ...args) {
  run("cargo", ["+1.91.0", command, "--locked", "--manifest-path",
    `crates/${crate}/Cargo.toml`, ...args]);
}

async function buildExecutable(crate, name, ...args) {
  const manifest = resolve(root, `crates/${crate}/Cargo.toml`);
  const child = spawn("cargo", ["+1.91.0", "build", "--locked", "--manifest-path", manifest,
    ...args, "--bin", name, "--message-format=json-render-diagnostics"], {
    cwd: root, env, stdio: ["inherit", "pipe", "inherit"], windowsHide: true,
  });
  let executable;
  await Promise.all([
    new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(`cargo build failed with exit code ${code}`)));
    }),
    (async () => {
      for await (const line of createInterface({ input: child.stdout })) {
        let message;
        try { message = JSON.parse(line); }
        catch { process.stdout.write(`${line}\n`); continue; }
        if (message.reason === "compiler-message" && message.message?.rendered) process.stderr.write(message.message.rendered);
        if (message.reason === "compiler-artifact" && message.target?.name === name
          && message.target.kind.includes("bin") && !message.profile?.test
          && resolve(message.manifest_path) === manifest && message.executable) executable = message.executable;
      }
    })(),
  ]);
  if (!executable) throw new Error(`Cargo did not report the ${name} executable`);
  return executable;
}

run(process.execPath, ["scripts/build-mpd-resolver.mjs", "--check"]);
// Android owns a separate lock even though its runtime uses the shared Server.
cargo("fetch", "android");
cargo("test", "mpd");
// Run piik-nat's Monte Carlo plan tests optimized (~2s vs ~15-28s in debug).
cargo("test", "nat", "--release");
cargo("test", "core");
cargo("test", "core", "--features", "sqlite");
// Native's default capture feature needs platform SDKs; forwarding does not.
env.CHANNEL_NATIVE_EXECUTABLE = await buildExecutable("native", "piik-native", "--no-default-features");
cargo("test", "native", "--no-default-features");
// native_session launches the exact Native executable built above.
cargo("test", "server");
env.CHANNEL_EXECUTABLE = await buildExecutable("server", "piik-server");
const { buildWeb, verifyCheckoutWeb } = await import(pathToFileURL(join(root, "scripts/build-web.mjs")).href);
env.PIIK_WEB_DIR = env.PIIK_WEB_DIR
  ? verifyCheckoutWeb(root, env.PIIK_WEB_DIR)
  : buildWeb(root, { version: env.PIIK_BUILD_VERSION || "development",
    revision: env.PIIK_BUILD_REVISION || "development", cargoTarget: target });
run(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "crates/browser/tsconfig.json"]);
run(process.execPath, ["crates/server/run-browser-check.mjs", "--protocol", "--built-server"]);
process.stdout.write("Rust, Web/WASM and protocol checks passed (capture disabled).\n");
