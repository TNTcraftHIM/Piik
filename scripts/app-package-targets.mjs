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
    tunnelAsset: "cloudflared-windows-amd64.exe",
    tunnelSha256: "d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba",
    tunnelArchive: false,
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
    tunnelAsset: "cloudflared-linux-amd64",
    tunnelSha256: "55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef",
    tunnelArchive: false,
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
    tunnelAsset: "cloudflared-linux-arm64",
    tunnelSha256: "113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373",
    tunnelArchive: false,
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
    tunnelAsset: "cloudflared-darwin-arm64.tgz",
    tunnelSha256: "898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60",
    tunnelArchive: true,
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
    tunnelAsset: "cloudflared-darwin-amd64.tgz",
    tunnelSha256: "09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7",
    tunnelArchive: true,
  },
];

export function appArtifactName(targetId) {
  return targetId === ANDROID_APP_PACKAGE_TARGET.id ? ANDROID_APP_PACKAGE_TARGET.artifact : `piik-app-${targetId}.zip`;
}

export function appPackageTarget(id) {
  return APP_PACKAGE_TARGETS.find((target) => target.id === id) ?? null;
}

// Finder can relocate a downloaded .app independently of its ZIP neighbours.
// Keep the executable and its existing relative runtime paths inside the bundle.
export function appPackageDirectory(target) {
  return target.goos === "darwin" ? "Piik App.app/Contents/MacOS" : "";
}
