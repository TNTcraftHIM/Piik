#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { appPackageTarget, appPackagePaths, CLOUDFLARED_VERSION, MACOS_MIN_VERSION } from "./app-package-targets.mjs";
import { collectAppBundleLayout } from "./app-bundle-layout.mjs";
import { writeAppPlatformAssets } from "./app-icons.mjs";
import { writeAppLicenseNotices } from "./package-licenses.mjs";
import { copyChannelWeb } from "./channel-web-artifact.mjs";
import { buildWeb } from "./build-web.mjs";
import { assertBuildInputRetained, assertCleanRevision, resetBuildWorkspace } from "./build-workspace.mjs";
import { buildVersion } from "./release-version.mjs";
import { assertTargetExecutable } from "./check-app-package.mjs";
import { windowsCaptureEnvironment } from "./windows-capture-deps.mjs";
import { packageCompiler } from "./packaged-build.mjs";

function fail(message) {
  throw new Error(message);
}

function run(command, args, cwd, environment = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    env: environment,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    fail(`${command} failed: ${[result.stdout, result.stderr].filter(Boolean).join("\n").trim()}`);
  }
  return result.stdout.trim();
}

function assertOutputDirectory(repositoryRoot, outputRoot, target) {
  const path = relative(repositoryRoot, outputRoot);
  const candidateOutput = join(repositoryRoot, "build", "app-package", target.id,
    "candidate", `piik-app-${target.id}`);
  if (outputRoot !== candidateOutput &&
      (path === "" || (path.split(/[\\/]/)[0] !== ".." && !isAbsolute(path)))) {
    fail("App output must be outside the repository or its exact candidate workspace");
  }
  if (outputRoot === candidateOutput) {
    for (let parent = dirname(outputRoot); parent !== repositoryRoot; parent = dirname(parent)) {
      const metadata = lstatSync(parent, { throwIfNoEntry: false });
      if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink() ||
          realpathSync(parent) !== parent)) fail("App candidate output must not contain links");
    }
  }
  if (existsSync(outputRoot)) {
    fail("App output directory must not already exist");
  }
}

const outputArgument = process.argv[2];
const options = process.argv.slice(3);
if (!outputArgument || outputArgument.startsWith("--")) {
  fail(
    "Usage: node scripts/assemble-app.mjs <new-output-directory> --target <target> [--with-tunnel] [--web <built-web-directory>]",
  );
}

let targetArgument = null;
let withTunnel = false;
let webArgument;
for (let index = 0; index < options.length; index++) {
  const name = options[index];
  if (name === "--with-tunnel" && !withTunnel) {
    withTunnel = true;
    continue;
  }
  const value = options[++index];
  if (!value || value.startsWith("--") || (name !== "--target" && name !== "--web")) {
    fail("App package option is invalid");
  }
  if (name === "--target" && targetArgument === null) {
    targetArgument = value;
  } else if (name === "--web" && webArgument === undefined) {
    webArgument = value;
  } else {
    fail("App package option is duplicated");
  }
}
const target = appPackageTarget(targetArgument);
if (!target) fail("App package target is invalid");
if (process.platform !== target.nodePlatform || process.arch !== target.nodeArch) {
  fail(`App target ${target.id} requires its native runner`);
}

const repositoryRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const outputRoot = resolve(process.cwd(), outputArgument);
assertOutputDirectory(repositoryRoot, outputRoot, target);

const revision = assertCleanRevision(repositoryRoot);
const version = buildVersion(repositoryRoot, revision);

const assembly = join(repositoryRoot, "build", "app-package", target.id, "assembly");
const tunnelAsset = withTunnel && process.env.PIIK_CLOUDFLARED_ASSET;
if (webArgument !== undefined) assertBuildInputRetained(webArgument, assembly);
if (tunnelAsset) assertBuildInputRetained(tunnelAsset, assembly);
const temporaryRoot = resetBuildWorkspace(repositoryRoot, "app-package", target.id, "assembly");
const packageRoot = join(temporaryRoot, "package");
const { app: appPath, tunnel, resources, bundle } = appPackagePaths(packageRoot, target);
let outputOwned = false;
try {
  const identity = { version, revision };
  const web = webArgument ?? buildWeb(repositoryRoot, identity);
  mkdirSync(resources, { recursive: true });
  copyChannelWeb(web, join(resources, "web"), webArgument === undefined ? undefined : identity);

  if (withTunnel) {
    const { installDesktopTunnel } = await import("./cloudflared.mjs");
    mkdirSync(dirname(tunnel), { recursive: true });
    await installDesktopTunnel(target, tunnel, tunnelAsset);
    assertTargetExecutable(tunnel, target, "Public tunnel runtime");
    chmodSync(tunnel, 0o755);
    if (bundle) run("codesign", ["--verify", "--strict", tunnel], packageRoot);
  }

  writeAppLicenseNotices(repositoryRoot, resources, target, withTunnel ? CLOUDFLARED_VERSION : null);
  const platformAssets = writeAppPlatformAssets({
    packageRoot,
    target,
    version,
    revision,
    iconPath: join(repositoryRoot, "cmd", "piik-app", "piik.ico"),
  });
  writeFileSync(join(resources, "REVISION"), `${revision}\n`, "ascii");
  const bundleLayout = collectAppBundleLayout(packageRoot,
    relative(packageRoot, appPath).replaceAll("\\", "/"), { pendingEntrypoint: true });
  const cargoTarget = resolve(repositoryRoot, process.env.CARGO_TARGET_DIR || "crates/server/target");
  mkdirSync(cargoTarget, { recursive: true });
  const captureEnvironment = target.goos === "windows" ? windowsCaptureEnvironment(repositoryRoot) : {};
  const compiler = packageCompiler(repositoryRoot, cargoTarget, target.rustTarget, { ...process.env, ...captureEnvironment,
    ...(target.goos === "darwin" ? { MACOSX_DEPLOYMENT_TARGET: MACOS_MIN_VERSION } : {}),
    PIIK_APP_BUNDLE_LAYOUT: target.goos === "windows" ? JSON.stringify(bundleLayout) : "",
    PIIK_BUILD_VERSION: version, PIIK_BUILD_REVISION: revision, PIIK_BUILD_TARGET: target.id });
  run("cargo", ["+1.91.0", "build", "--locked", "--release",
    "--manifest-path", "crates/server/Cargo.toml", "--target-dir", cargoTarget,
    "--target", target.rustTarget, "--features", "capture", "--bin", "piik-app", ...compiler.args],
  repositoryRoot, compiler.env);
  copyFileSync(join(cargoTarget, target.rustTarget, "release",
    `piik-app${target.goos === "windows" ? ".exe" : ""}`), appPath);
  chmodSync(appPath, 0o755);
  assertTargetExecutable(appPath, target, "App executable");
  compiler.check(readFileSync(appPath));
  if (bundle) run("codesign", ["--force", "--sign", "-", bundle], packageRoot);

  assertCleanRevision(repositoryRoot, revision);
  mkdirSync(dirname(outputRoot), { recursive: true });
  mkdirSync(outputRoot, { recursive: false, mode: 0o700 });
  outputOwned = true;
  for (const entry of readdirSync(packageRoot)) {
    cpSync(join(packageRoot, entry), join(outputRoot, entry), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
  process.stdout.write(`${JSON.stringify({
    root: outputRoot,
    version,
    revision,
    target: target.id,
    platform: target.goos,
    arch: target.goarch,
    app: relative(packageRoot, appPath).replaceAll("\\", "/"),
    publicTunnel: withTunnel ? relative(packageRoot, tunnel).replaceAll("\\", "/") : null,
    platformAssets,
  })}\n`);
} catch (error) {
  if (outputOwned) rmSync(outputRoot, { recursive: true, force: true });
  throw error;
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true });
}
