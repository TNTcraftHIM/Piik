import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import semver from "semver";
import developmentVersion from "../crates/core/development-version.json" with { type: "json" };

const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
export const isReleaseVersion = (value) => typeof value === "string" &&
  /^v\d+\.\d+\.\d+$/.test(value) && semver.valid(value) !== null;

export function stableTags(root, ...filter) {
  return git(root, "tag", ...filter).split("\n").filter(isReleaseVersion).sort(semver.rcompare);
}

// Known standalone surfaces do not change the shipped App/Server. Everything
// else stays eligible, including shared UI, public assets, licenses and build
// inputs, including Rust runtime checks and native capture packaging.
const exclude = (path) => `:(top,glob,exclude)${path}`;
const documentationPaths = ["site/**", "docs/**"].map(exclude);
const nonProductPaths = [
  "tests/**", ".agents/**", ".codex/**", ".githooks/**",
  "*.md", ".gitignore", ".env.example", "vitest.config.ts",
  "cmd/**/*.md", "native/**/*.md", "src/**/*.md", "mobile/**/*.md",
  // The text participant SDK ships crates/browser/node/README.md. Exclude only known developer guides.
  "crates/browser/README.md", "crates/browser/examples/README.md", "crates/core/README.md",
  "crates/mpd/README.md", "crates/nat/README.md", "crates/native/README.md", "crates/server/README.md",
  ".github/ISSUE_TEMPLATE/**", ".github/pull_request_template.md",
  ".github/workflows/website.yml", ".github/workflows/atomgit-mirror.yml",
  ".github/workflows/signpath-test.yml",
  ".github/workflows/app-assets.yml", ".github/actions/cloudflare-pages/action.yml",
  "deploy/cloudflare/app-assets/**", "scripts/stage-app-assets.mjs",
  ".github/workflows/repository-hygiene.yml", ".github/actions/rust-tool/action.yml",
  // Retired workflow deletions remain outside historical product diffs.
  ".github/workflows/signpath-resources.patch",
  ".github/workflows/gitee-mirror.yml",
  "scripts/build-website.mjs", "scripts/update-website-hero.mjs", "scripts/build-film-controls.mjs",
  "scripts/update-guide-images.mjs", "scripts/update-guide-diagrams.tsx",
  "scripts/check-docs.mjs", "scripts/check-container.mjs", "scripts/markdown-slug.mjs", "scripts/check-project-state.*", "scripts/install-hooks.*",
  "scripts/required-project-paths.txt", "scripts/tsconfig.json",
  "scripts/release-*.mjs", "scripts/publish-release.mjs", "scripts/publish-container.mjs", "scripts/mirror-release.mjs",
  "scripts/*-gate.*", "scripts/*-probe.*", "scripts/browser-*", "scripts/encoded-*",
  "scripts/network-lab.ts", "scripts/network-lab/**", "scripts/media-gate-geometry.ts",
  "deploy/release-server.sh",
].map(exclude).concat(documentationPaths);

function documentationOnlyPush(root, before, head) {
  if (!/^[a-f0-9]{40}$/.test(before ?? "")) return false;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", before, head], { cwd: root, stdio: "ignore" });
    const diff = ["diff", "--name-only", "--no-renames", before, head, "--", "."];
    return git(root, ...diff) !== "" && git(root, ...diff, ...documentationPaths) === "";
  } catch {
    return false;
  }
}

export function hasProductChanges(root, base, head) {
  if (![base, head].every(value => /^[a-f0-9]{40}$/.test(value))) {
    throw new Error("Product comparison requires full commit SHAs");
  }
  return git(root, "diff", "--name-only", "--no-renames", `${base}...${head}`, "--", ".", ...nonProductPaths) !== "";
}

// Both version selection and public notes use this same set of product commits.
// Git handles deletions and moves across the boundary; no workflow path filter
// can hide an earlier product change whose publication needs to be retried.
export function releaseCommits(root, revision, previous) {
  const records = git(root, "log", "--first-parent", "--reverse", "--no-renames", "--format=%H%x00%B%x00",
    ...(previous ? [`${previous}..${revision}`, "--", ".", ...nonProductPaths] : ["-1", revision])).split("\0");
  const commits = [];
  for (let index = 0; index + 1 < records.length; index += 2) {
    commits.push({ revision: records[index].trim(), message: records[index + 1].trim() });
  }
  return commits;
}

export function productVersion(version = "development") {
  if (version === "development") return developmentVersion;
  const parsed = semver.parse(version);
  if (!parsed || version !== `v${parsed.version}`)
    throw new Error("Build version must be vMAJOR.MINOR.PATCH with an optional prerelease suffix, or development");
  const { major, minor } = parsed;
  if (major > 0xffffffff || minor > 0xffffffff) throw new Error("Product major/minor exceeds u32");
  return { major, minor };
}

export const productVersionDefine = (version = "development") => ({
  "import.meta.env.VITE_PIIK_VERSION": JSON.stringify(version),
  __PIIK_PRODUCT_VERSION__: JSON.stringify(productVersion(version)),
});

// Prerelease candidates are explicit build inputs, never inferred stable releases.
export function buildVersion(root, revision, requested = process.env.PIIK_BUILD_VERSION) {
  const version = requested || stableTags(root, "--points-at", revision)[0] || "development";
  if (version === "development") return version;
  productVersion(version);
  if (git(root, "tag", "--list", version) &&
      git(root, "rev-parse", `${version}^{commit}`) !== revision) {
    throw new Error("A release version cannot identify two source revisions");
  }
  return version;
}

export function planRelease(root) {
  const revision = git(root, "rev-parse", "HEAD");
  const previous = stableTags(root, "--merged", "HEAD")[0];
  if (previous && git(root, "rev-parse", `${previous}^{commit}`) === revision) {
    // A tag may predate its Release. Draft creation itself does not create a tag.
    return publication(previous);
  }
  let version = "v1.0.0";
  if (previous) {
    // Main contains one squash commit per accepted PR. A rerun includes any
    // unreleased commits, so a later fix cannot hide an earlier breaking change.
    const messages = releaseCommits(root, revision, previous).map((commit) => commit.message);
    if (!messages.length) return { version: "development", revision, publish: false };
    const subjects = messages.map((message) => message.trim().split(/\r?\n/, 1)[0]);
    const breaking = subjects.some((subject) => /^[a-z]+(?:\([^\r\n)]+\))?!: /i.test(subject)) ||
      messages.some((message) => /^BREAKING[ -]CHANGE: /m.test(message));
    const feature = subjects.some((subject) => /^feat(?:\([^\r\n)]+\))?: /i.test(subject));
    version = `v${semver.inc(previous, breaking ? "major" : feature ? "minor" : "patch")}`;
  }
  return publication(buildVersion(root, revision, version));

  function publication(version) {
    const identity = JSON.parse(readFileSync(join(root, "crates/core/development-version.json"), "utf8"));
    if (semver.major(version) < identity.major)
      throw new Error(`Planned release ${version} is below source major ${identity.major}; check the breaking-change declaration.`);
    return { version, revision, publish: true };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2] ?? "build";
  if (mode !== "plan" && mode !== "build") throw new Error("Use release-version.mjs plan|build [--github-output]");
  const root = process.cwd();
  const revision = git(root, "rev-parse", "HEAD");
  const identity = mode === "plan" ? planRelease(root)
    : { version: buildVersion(root, revision), revision, publish: false };
  if (process.argv.includes("--github-output")) {
    if (!process.env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is missing");
    const fullValidation = identity.publish || !documentationOnlyPush(root, process.env.PIIK_PUSH_BEFORE_SHA, revision);
    appendFileSync(process.env.GITHUB_OUTPUT,
      Object.entries({ ...identity, full_validation: fullValidation }).map(([key, value]) => `${key}=${value}\n`).join(""));
  }
  process.stdout.write(`${JSON.stringify(identity)}\n`);
}
