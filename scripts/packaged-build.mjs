import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve, sep } from "node:path";

// Some native dependencies build under Windows short names to stay within MAX_PATH.
// Pass paths as data. None of the directory names becomes PowerShell source.
function shortNames(paths) {
  const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const code = [
    "$ErrorActionPreference='Stop'",
    "$fs = New-Object -ComObject Scripting.FileSystemObject",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "foreach ($path in (ConvertFrom-Json $env:PIIK_BUILD_ROOTS)) { $fs.GetFolder($path).ShortPath }",
  ].join("; ");
  return execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", code], {
    env: { ...process.env, PIIK_BUILD_ROOTS: JSON.stringify(paths) }, windowsHide: true, encoding: "utf8",
  }).trimEnd().split(/\r?\n/);
}

function rootsOf(root, targetDir, env, cwd, native) {
  const home = homedir(), roots = new Map();
  for (const [name, dir] of [
    ["home", home], ["cargo", env.CARGO_HOME || join(home, ".cargo")], ["src", root], ["out", targetDir],
  ]) {
    const from = resolve(cwd, dir);
    if (from === parse(from).root) continue;
    roots.set(from, name);
    if (existsSync(from)) roots.set(realpathSync.native(from), name);
  }
  if (native && process.platform === "win32") {
    const paths = [...roots.keys()].filter(path => existsSync(path));
    const aliases = shortNames(paths);
    if (aliases.length !== paths.length) throw new Error("Incomplete Windows build root mapping");
    aliases.forEach((path, i) => roots.set(path, roots.get(paths[i])));
  }
  return [...roots].sort(([a], [b]) => a.length - b.length).map(([path, name]) => [path + sep, "/piik/" + name + "/"]);
}

function append(env, key, extra) {
  env[key] = [env[key], ...extra].filter(Boolean).join(" ");
}

// Cargo uses the first flag source it finds. A target array extends the repository's
// CRT and linker settings. An explicit flags environment takes precedence over both.
export function packageCompiler(root, targetDir, triple, environment = process.env, cwd = root) {
  const env = { ...environment }, args = [];
  const native = triple !== "wasm32-unknown-unknown";
  const roots = rootsOf(root, targetDir, env, cwd, native);
  const paths = roots.flatMap(([from, to]) => sep === "\\"
    ? [[from, to], [from.replaceAll("\\", "/"), to]] : [[from, to]]);
  const remap = paths.map(([from, to]) => "--remap-path-prefix=" + from + "=" + to);
  if (env.CARGO_ENCODED_RUSTFLAGS !== undefined || env.RUSTFLAGS !== undefined) {
    const flags = env.CARGO_ENCODED_RUSTFLAGS ?? env.RUSTFLAGS.split(" ").map(s => s.trim()).filter(Boolean).join("\x1f");
    env.CARGO_ENCODED_RUSTFLAGS = [flags, ...remap].filter(Boolean).join("\x1f");
  } else {
    args.push("--config", "target." + triple + ".rustflags=" + JSON.stringify(remap));
  }
  if (triple.endsWith("-msvc")) {
    // CL uses the first matching map and requires deterministic compilation.
    // Use the PDB server so CMake's /Zi probes still write to the original output directory.
    append(env, "_CL_", ["/experimental:deterministic", "/FS",
      ...roots.reverse().map(([from, to]) => '"/pathmap:' + from + '=' + to + '"')]);
  } else if (native) {
    const key = triple.replaceAll("-", "_");
    const flags = paths.map(([from, to]) => "-ffile-prefix-map=" + from + "=" + to);
    if (flags.some(flag => /\s/.test(flag))) env.CC_SHELL_ESCAPED_FLAGS = "1";
    const values = env.CC_SHELL_ESCAPED_FLAGS === "1" ? flags.map(flag => JSON.stringify(flag)) : flags;
    for (const kind of ["CFLAGS_", "CXXFLAGS_"]) append(env, kind + key, values);
  }
  // Check file!() and __FILE__ in the actual output, including wide C literals.
  function check(bytes) {
    for (const [from] of paths) {
      if (bytes.includes(Buffer.from(from)) || bytes.includes(Buffer.from(from, "utf16le")))
        throw new Error("Package contains a local build path");
    }
  }
  return { args, env, check };
}
