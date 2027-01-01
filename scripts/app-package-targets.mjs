import { join } from "node:path";
import semver from "semver";

export const CLOUDFLARED_VERSION = "2026.12.2";
export const CLOUDFLARED_SOURCE_SHA256 = "27867a1032400efa3df42efdece0f86f1f46302066054501a1b4f7944e6e817a";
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
    tunnelSha256: "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264",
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
    tunnelSha256: "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2",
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
    tunnelSha256: "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947",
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
    tunnelArchiveSha256: "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3",
    tunnelSha256: "fc141a98e7ea45a691b9c5b72fde614b1e5f17bf4ae3e499084a8da6d6595082",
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
    tunnelArchiveSha256: "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97",
    tunnelSha256: "9baf2bba0c2d8e7cf4e78e7a452cd69a045d4c02d4b46e2267d2bb8e5230bbe7",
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
