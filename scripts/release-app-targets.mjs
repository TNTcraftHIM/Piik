import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { ANDROID_APP_PACKAGE_TARGET, APP_PACKAGE_TARGETS, appArtifactName } from "./app-package-targets.mjs";
import { isReleaseVersion } from "./release-version.mjs";

const runners = {
  "android-universal": "ubuntu-24.04",
  "windows-amd64": "windows-latest",
  "linux-amd64": "ubuntu-24.04",
  "linux-arm64": "ubuntu-24.04-arm",
  "darwin-arm64": "macos-15",
  "darwin-amd64": "macos-15-intel",
};
let targets = [ANDROID_APP_PACKAGE_TARGET, ...APP_PACKAGE_TARGETS];
const output = (name, value) => appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);

if (process.env.MISSING_APPS === "true") {
  const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
  const latest = JSON.parse(run("gh", "api", `repos/${process.env.GITHUB_REPOSITORY}/releases/latest`));
  const { tag_name: version, target_commitish: revision } = latest;
  if (latest.draft !== false || latest.prerelease !== false || !isReleaseVersion(version) || !/^[a-f0-9]{40}$/.test(revision) ||
      run("git", "rev-parse", `refs/tags/${version}^{commit}`) !== revision) {
    throw new Error("The published release and tag must identify the same commit");
  }
  run("git", "merge-base", "--is-ancestor", revision, "HEAD");
  targets = targets.filter(({ id }) => {
    const name = appArtifactName(id);
    const matches = latest.assets.filter(asset => asset.name === name);
    if (!matches.length) return true;
    const [asset] = matches;
    if (matches.length !== 1 || asset.state !== "uploaded" || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
      throw new Error(`Ambiguous or incomplete App attachment: ${name}`);
    }
    return false;
  });
  output("version", version);
  output("revision", revision);
}
output("apps", JSON.stringify(targets.map(({ id }) => {
  if (!runners[id]) throw new Error(`No runner for ${id}`);
  return { target: id, runner: runners[id] };
})));
