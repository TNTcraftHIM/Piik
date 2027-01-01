import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import semver from "semver";
import { readReleaseArtifacts } from "./release-artifacts.mjs";
import { releaseNotes } from "./release-notes.mjs";

const [directory, version, revision, option] = process.argv.slice(2);
if (option && option !== "--dry-run") {
  throw new Error("Use publish-release.mjs <artifacts> <version> <full-SHA> [--dry-run]");
}
const artifacts = readReleaseArtifacts(directory, version, revision);
const files = artifacts.files.map((file) => file.path);
if (option === "--dry-run") {
  process.stdout.write(`${JSON.stringify({ version, revision, targets: artifacts.targets, files: files.length })}\n`);
} else {
  const repository = process.env.GITHUB_REPOSITORY || "TNTcraftHIM/Piik";
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  function verifyTag(required = false) {
    // A successful empty match is absence; API/authentication errors must fail.
    const references = JSON.parse(gh("api", `repos/${repository}/git/matching-refs/tags/${version}`));
    const tag = references.find((reference) => reference.ref === `refs/tags/${version}`);
    if (!tag) {
      if (required) throw new Error("Published release tag is missing");
      return;
    }
    let object = tag.object;
    while (object.type === "tag") {
      object = JSON.parse(gh("api", `repos/${repository}/git/tags/${object.sha}`)).object;
    }
    if (object.type !== "commit" || object.sha !== revision) {
      throw new Error("Release tag belongs to a different source revision");
    }
  }
  function readReleases() {
    return gh("api", `repos/${repository}/releases?per_page=100`, "--paginate", "--jq",
      `.[] | if .tag_name == "${version}" then {tag_name,target_commitish,draft,prerelease,body,assets:[.assets[] | {name,state,size,digest}]} else {tag_name,draft,prerelease} end | @json`)
      .trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  }
  function verifyPackages(release, draft) {
    if (release?.target_commitish !== revision || release.draft !== draft || release.prerelease !== false) {
      throw new Error(`Expected a matching ${draft ? "draft" : "stable release"} for ${version}`);
    }
    if (release.assets.length !== artifacts.files.length || artifacts.files.some(file =>
      !release.assets.some(asset => asset.name === file.name && asset.state === "uploaded" &&
        asset.size === file.size && asset.digest === `sha256:${file.sha256}`))) {
      throw new Error(draft ? "Draft attachments do not match the verified packages"
        : "Published release is incomplete; publish a new version instead of modifying it");
    }
  }
  verifyTag();
  const releases = readReleases();
  const existing = releases.find((release) => release.tag_name === version);
  if (existing) {
    if (existing.target_commitish !== revision) throw new Error("Existing release belongs to a different source revision");
    if (existing.prerelease !== false) throw new Error("A prerelease cannot stand in for a stable release");
    if (existing.draft !== true) {
      verifyTag(true);
      verifyPackages(existing, false);
      process.stdout.write(`Release ${version} is already published; left unchanged.\n`);
      process.exit(0);
    }
  }
  const checksums = artifacts.files.map((file) => `${file.sha256}  ${file.name}`).join("\n");
  const start = "<!-- piik-build-checksums:start -->", end = "<!-- piik-build-checksums:end -->";
  const generated = `${start}\n<details>\n<summary>构建与校验 / Build and checksums</summary>\n\n` +
    `[Source / 源码: ${revision}](https://github.com/${repository}/commit/${revision})\n\n` +
    `SHA-256:\n\n\`\`\`text\n${checksums}\n\`\`\`\n\n</details>\n${end}`;
  const copy = existing ? existing.body ?? "" : releaseNotes(process.cwd(), version, revision, repository);
  const begin = copy.indexOf(start), finish = copy.indexOf(end);
  if ((begin < 0) !== (finish < 0) || finish < begin ||
      (begin >= 0 && (copy.indexOf(start, begin + start.length) >= 0 || copy.indexOf(end, finish + end.length) >= 0))) {
    throw new Error("Draft build/checksum section is ambiguous; repair its markers before retrying");
  }
  // A retried build may have different archive bytes at the same source SHA.
  // Preserve reviewed prose while refreshing only this generated draft section.
  const body = begin < 0 ? `${copy}\n\n${generated}\n`
    : copy.slice(0, begin) + generated + copy.slice(finish + end.length);
  const notes = join(tmpdir(), `piik-release-notes-${randomUUID()}.md`);
  writeFileSync(notes, body, { flag: "wx" });
  try {
    if (!existing) {
      gh("release", "create", version, "--repo", repository, "--target", revision,
        "--draft", "--title", `Piik ${version}`, "--notes-file", notes);
    } else {
      gh("release", "edit", version, "--repo", repository, "--notes-file", notes);
    }
  } finally {
    rmSync(notes);
  }
  // Clobber is limited to our same-revision draft; published versions are never changed.
  gh("release", "upload", version, "--repo", repository, "--clobber", ...files);
  const uploaded = readReleases();
  verifyPackages(uploaded.find(release => release.tag_name === version), true);
  const latest = !uploaded.some((release) => !release.draft && !release.prerelease &&
    /^v\d+\.\d+\.\d+$/.test(release.tag_name) && semver.valid(release.tag_name) &&
    semver.gt(release.tag_name, version));
  verifyTag();
  gh("release", "edit", version, "--repo", repository, "--draft=false", `--latest=${latest}`);
  verifyTag(true);
  verifyPackages(readReleases().find(release => release.tag_name === version), false);
  process.stdout.write(`Published ${version} from ${revision}.\n`);
}
