import { join } from "node:path";
import semver from "semver";

export const CLOUDFLARED_VERSION = "2026.12.0";
export const CLOUDFLARED_SOURCE_SHA256 = "e20d1f1d1722bd15877a0efc573b4be7e564eaae55e66de8ff0d89fbb5add93e";
export const MACOS_MIN_VERSION = "13.0";

// Android packages both supported ABIs in one installable APK, not a Go CLI.
export const ANDROID_APP_PACKAGE_TARGET = {
  id: "android-universal",
  artifact: "piik-app-android-universal.apk",
};

export function androidVersionCode(version) {
  if (version === "development") return 1;
  const { major, minor, patch } = semver.parse(version);
  const code = major * 1_000_000 + minor * 1_000 + patch;
  if (minor > 999 || patch > 999 || !Number.isSafeInteger(code) || code < 1 || code > 2_100_000_000) {
    throw new Error("Android versionCode requires minor/patch <= 999 and a code in 1..2100000000");
  }
  return code;
}

export const APP_PACKAGE_TARGETS = [
  {
    id: "windows-amd64",
    nodePlatform: "win32",
    nodeArch: "x64",
    goos: "windows",
    goarch: "amd64",
    rustTarget: "x86_64-pc-windows-msvc",
    appName: "piik-app.exe",
    tunnelName: "cloudflared.exe",
  },
  {
    id: "linux-amd64",
    nodePlatform: "linux",
    nodeArch: "x64",
    goos: "linux",
    goarch: "amd64",
    rustTarget: "x86_64-unknown-linux-gnu",
    appName: "piik-app",
    tunnelName: "cloudflared",
  },
  {
    id: "linux-arm64",
    nodePlatform: "linux",
    nodeArch: "arm64",
    goos: "linux",
    goarch: "arm64",
    rustTarget: "aarch64-unknown-linux-gnu",
    appName: "piik-app",
    tunnelName: "cloudflared",
  },
  {
    id: "darwin-arm64",
    nodePlatform: "darwin",
    nodeArch: "arm64",
    goos: "darwin",
    goarch: "arm64",
    rustTarget: "aarch64-apple-darwin",
    appName: "piik-app",
    tunnelName: "cloudflared",
  },
  {
    id: "darwin-amd64",
    nodePlatform: "darwin",
    nodeArch: "x64",
    goos: "darwin",
    goarch: "amd64",
    rustTarget: "x86_64-apple-darwin",
    appName: "piik-app",
    tunnelName: "cloudflared",
  },
];

export function appArtifactName(targetId) {
  return targetId === ANDROID_APP_PACKAGE_TARGET.id ? ANDROID_APP_PACKAGE_TARGET.artifact : `piik-app-${targetId}.zip`;
}

export function appPackageTarget(id) {
  return APP_PACKAGE_TARGETS.find((target) => target.id === id) ?? null;
}

// Keep Mac executables separate from sealed resources, all inside the movable .app.
export function appPackagePaths(root, target) {
  const bundle = target.goos === "darwin" ? join(root, "Piik App.app") : null;
  const bin = bundle ? join(bundle, "Contents", "MacOS") : root;
  return {
    bundle,
    app: join(bin, target.appName),
    tunnel: join(bundle ? bin : join(root, "runtime", "tunnel"), target.tunnelName),
    resources: bundle ? join(bundle, "Contents", "Resources") : root,
  };
}
