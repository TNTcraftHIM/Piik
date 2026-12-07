import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This official port fixes both the libvpx source and its MSVC build patches.
const VCPKG_REVISION = "9a5dfef5d1a0438a7d24856a85bd60f309d355e9";
const TRIPLET = "x64-windows-static";

/** Prepare the standalone Windows capture build dependencies. */
export function windowsCaptureEnvironment(repositoryRoot, outputDirectory = join(repositoryRoot, "build", "native-deps")) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows capture requires its native x64 MSVC runner.");
  const owner = resolve(outputDirectory);
  const source = join(owner, `vcpkg-${VCPKG_REVISION.slice(0, 12)}`);
  const installed = join(source, "installed", TRIPLET);
  const environment = { ...process.env, VCPKG_MAX_CONCURRENCY: "2", VCPKG_DISABLE_METRICS: "1" };
  const run = (command, args, cwd = owner) => {
    const result = spawnSync(command, args, { cwd, env: environment, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} failed: ${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    return result.stdout.trim();
  };
  const vpx = process.env.VPX_LIB_DIR ? {} : prepareVpx();
  function prepareVpx() {
    if (!existsSync(source)) {
      mkdirSync(source, { recursive: true });
      run("git", ["-C", source, "init", "--quiet"]);
      run("git", ["-C", source, "remote", "add", "origin", "https://github.com/microsoft/vcpkg"]);
    }
    if (!existsSync(join(source, "bootstrap-vcpkg.bat"))) {
      run("git", ["-C", source, "fetch", "--depth=1", "origin", VCPKG_REVISION]);
      run("git", ["-C", source, "checkout", "--detach", "--quiet", "FETCH_HEAD"]);
    }
    if (run("git", ["-C", source, "rev-parse", "HEAD"]) !== VCPKG_REVISION) throw new Error("Windows dependency checkout does not match its pinned revision.");
    const port = JSON.parse(readFileSync(join(source, "ports", "libvpx", "vcpkg.json"), "utf8"));
    const vcpkg = join(source, "vcpkg.exe");
    // By path: cmd does not search the current directory when NoDefaultCurrentDirectoryInExePath is set.
    if (!existsSync(vcpkg)) run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", ".\\bootstrap-vcpkg.bat", "-disableMetrics"], source);
    if (!existsSync(join(installed, "lib", "vpx.lib"))) {
      process.stderr.write("Building pinned standalone libvpx for Windows capture (two jobs).\n");
      run(vcpkg, ["install", `libvpx[realtime]:${TRIPLET}`, "--classic", "--disable-metrics"], source);
    }
    return { VPX_LIB_DIR: join(installed, "lib"), VPX_INCLUDE_DIR: join(installed, "include"), VPX_VERSION: port.version, VPX_STATIC: "1" };
  }
  // libaom-sys builds its vendored encoder. Keep NASM in this dependency cache.
  mkdirSync(owner, { recursive: true });
  const system = join(process.env.SystemRoot, "System32");
  const nasm = join(owner, "nasm-2.16.03", "nasm.exe");
  if (!existsSync(nasm)) {
    const archive = join(owner, "nasm-2.16.03-win64.zip");
    if (!existsSync(archive)) run(join(system, "curl.exe"), ["--fail", "--location", "--output", archive,
      "https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/win64/nasm-2.16.03-win64.zip"]);
    if (createHash("sha256").update(readFileSync(archive)).digest("hex") !==
      "3ee4782247bcb874378d02f7eab4e294a84d3d15f3f6ee2de2f47a46aa7226e6")
      throw new Error("Windows NASM archive checksum mismatch.");
    run(join(system, "tar.exe"), ["-xf", archive, "-C", owner]);
  }
  const vswhere = join(process.env["ProgramFiles(x86)"], "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const cmake = run(vswhere, ["-latest", "-products", "*", "-find",
    "Common7\\IDE\\CommonExtensions\\Microsoft\\CMake\\CMake\\bin\\cmake.exe"]);
  const git = run("git", ["--exec-path"]);
  const perl = join(resolve(git, "..", "..", ".."), "usr", "bin");
  const toolPaths = [dirname(nasm), ...(cmake ? [dirname(cmake.split(/\r?\n/)[0])] : [])];
  return {
    // Git's Perl directory also contains link.exe; keep the caller's MSVC linker first.
    PATH: [...toolPaths, process.env.PATH, perl].join(";"),
    ...vpx,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 3) throw new Error("Usage: node scripts/windows-capture-deps.mjs [output-directory]");
  const output = process.argv[2];
  const env = windowsCaptureEnvironment(resolve(fileURLToPath(new URL("..", import.meta.url))), output);
  process.stdout.write(JSON.stringify(env) + "\n");
}
