#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import semver from "semver";
import { extractZip, tarExecutable } from "./archive-tool.mjs";
import { isReleaseVersion } from "./release-version.mjs";
import { SERVER_PACKAGE_TARGETS, serverReleaseNames } from "./server-package-targets.mjs";

export const ARCHIVE_CANDIDATES = SERVER_PACKAGE_TARGETS.map((target) => serverReleaseNames(target).artifact);
/** First stable release that emits build/channel-web/asset-integrity.json for CDN offloading. */
export const FIRST_ASSET_INTEGRITY_RELEASE = "3.2.0";
export const GITHUB_RELEASES_JQ =
  "[.[] | {tag_name, draft, prerelease, assets: [.assets[] | {name}]}]";
const GH_MAX_BUFFER = 16 * 1024 * 1024;

function sha384Sri(bytes) {
  return `sha384-${createHash("sha384").update(bytes).digest("base64")}`;
}

function createOutput(path) {
  // A command-line --out can name an existing site or even the source tree.
  // Cleanup is allowed only after this invocation created a fresh directory.
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(path);
}

function validateManifestPath(assetPath) {
  if (
    typeof assetPath !== "string" ||
    assetPath.includes("..") ||
    !/^\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css|wasm)$/.test(assetPath)
  ) {
    throw new Error(`Invalid asset-integrity path: ${assetPath}`);
  }
}

/**
 * Verifies every entry in `<sourceWebDir>/asset-integrity.json` against its
 * SHA-384 digest and copies only verified `/assets/*.{js,css,wasm}` plus
 * `asset-integrity.json` into `destinationDir`.
 */
export function stageWebAssets(sourceWebDir, destinationDir, { expectedVersion } = {}) {
  const manifestPath = join(sourceWebDir, "asset-integrity.json");
  if (!existsSync(manifestPath)) return null;
  const manifestText = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestText);
  if (!manifest || typeof manifest.integrity !== "object" || manifest.integrity === null) {
    throw new Error(`Malformed asset-integrity.json in ${sourceWebDir}`);
  }
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(
      `asset-integrity.json version mismatch: expected ${expectedVersion}, got ${manifest.version}`,
    );
  }
  const entries = Object.entries(manifest.integrity);
  if (entries.length === 0) {
    throw new Error(`Empty integrity map in ${manifestPath}`);
  }
  const wasmSizes = manifest.wasmSizes;
  if (wasmSizes !== undefined && (typeof wasmSizes !== "object" || wasmSizes === null || Array.isArray(wasmSizes))) {
    throw new Error(`Malformed wasmSizes in ${manifestPath}`);
  }
  for (const [wasmPath, declaredSize] of Object.entries(wasmSizes ?? {})) {
    validateManifestPath(wasmPath);
    if (!wasmPath.endsWith(".wasm") || !(wasmPath in manifest.integrity)) {
      throw new Error(`Unexpected wasmSizes entry in ${manifestPath}: ${wasmPath}`);
    }
    if (!Number.isSafeInteger(declaredSize) || declaredSize <= 0) {
      throw new Error(`Invalid wasmSizes byte length for ${wasmPath}`);
    }
  }

  for (const path of [manifest.entryScript, manifest.entryStyle, ...(manifest.preloads ?? [])]) {
    if (!Object.hasOwn(manifest.integrity, path)) throw new Error(`Missing entry digest for ${path}`);
  }
  if (!lstatSync(join(sourceWebDir, "assets")).isDirectory()) throw new Error("Expected an assets directory");
  createOutput(destinationDir);

  try {
    mkdirSync(join(destinationDir, "assets"));
    let count = 0;
    let totalBytes = 0;
    for (const [assetPath, expectedSri] of entries) {
      validateManifestPath(assetPath);
      if (typeof expectedSri !== "string" || !expectedSri.startsWith("sha384-")) {
        throw new Error(`Invalid SRI digest for ${assetPath}`);
      }
      const filename = assetPath.slice("/assets/".length);
      const src = join(sourceWebDir, "assets", filename);
      if (!lstatSync(src, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing hashed asset referenced by asset-integrity.json: ${assetPath}`);
      }
      const bytes = readFileSync(src);
      const actualSri = sha384Sri(bytes);
      if (actualSri !== expectedSri) {
        throw new Error(`SRI mismatch for ${assetPath}: expected ${expectedSri}, got ${actualSri}`);
      }
      if (assetPath.endsWith(".wasm")) {
        const declaredSize = wasmSizes?.[assetPath];
        if (!Number.isSafeInteger(declaredSize) || declaredSize !== bytes.length) {
          throw new Error(
            `WASM size mismatch for ${assetPath}: expected ${declaredSize}, got ${bytes.length}`,
          );
        }
      }
      writeFileSync(join(destinationDir, "assets", filename), bytes, { flag: "wx" });
      count++;
      totalBytes += bytes.length;
    }
    writeFileSync(join(destinationDir, "asset-integrity.json"), manifestText);
    return { version: manifest.version, count, totalBytes };
  } catch (error) {
    rmSync(destinationDir, { recursive: true, force: true });
    throw error;
  }
}

/** Extracts a server release archive (.tar.gz or .zip) and stages its verified Web assets. */
export function stageArchiveAssets(archivePath, destinationDir, options = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "piik-stage-assets-"));
  try {
    if (archivePath.endsWith(".zip")) {
      extractZip(archivePath, scratch);
    } else if (archivePath.endsWith(".tar.gz") || archivePath.endsWith(".tgz")) {
      execFileSync(tarExecutable(), ["-xzf", resolve(archivePath), "-C", scratch], {
        stdio: "pipe",
        windowsHide: true,
      });
    } else {
      throw new Error(`Unsupported release archive format: ${archivePath}`);
    }
    const webDir = join(scratch, "web");
    if (!existsSync(join(webDir, "asset-integrity.json"))) return null;
    return stageWebAssets(webDir, destinationDir, options);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function execGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: GH_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function selectReleaseArchive(release) {
  return ARCHIVE_CANDIDATES
    .map((name) => release.assets?.find((item) => item.name === name))
    .find(Boolean) ?? null;
}

export function stageFromGithubReleases(repo, outDir, limit, { gh = execGh, requiredTag = "" } = {}) {
  const raw = gh([
    "api",
    `repos/${repo}/releases?per_page=30`,
    "--jq",
    GITHUB_RELEASES_JQ,
  ]);
  const candidates = JSON.parse(raw)
    .filter((release) =>
      !release.draft &&
      !release.prerelease &&
      isReleaseVersion(release.tag_name) &&
      semver.gte(release.tag_name, FIRST_ASSET_INTEGRITY_RELEASE),
    )
    .map((release) => ({ release, asset: selectReleaseArchive(release) }))
    .filter(({ asset }) => Boolean(asset))
    .slice(0, limit);

  createOutput(outDir);
  const staged = [];
  try {
    for (const { release, asset } of candidates) {
      const scratch = mkdtempSync(join(tmpdir(), `piik-rel-${release.tag_name}-`));
      try {
        gh(["release", "download", release.tag_name, "--repo", repo, "--pattern", asset.name, "--dir", scratch]);
        const result = stageArchiveAssets(
          join(scratch, asset.name),
          join(outDir, release.tag_name),
          { expectedVersion: release.tag_name },
        );
        if (!result) {
          console.log(`Skipped ${release.tag_name} (no asset-integrity.json).`);
          continue;
        }
        staged.push({ tag: release.tag_name, ...result });
        console.log(
          `Staged ${release.tag_name}: ${result.count} verified assets (${(result.totalBytes / 1024 / 1024).toFixed(2)} MiB).`,
        );
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    // Pages replaces the entire project on upload. Never drop the current release
    // if a listing is stale, a package is missing or its manifest is absent.
    if (requiredTag && !staged.some(({ tag }) => tag === requiredTag)) {
      throw new Error(`Missing verified Web assets for ${requiredTag}`);
    }
    return staged;
  } catch (error) {
    rmSync(outDir, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      web: { type: "string" },
      archive: { type: "string" },
      tag: { type: "string" },
      "github-repo": { type: "string" },
      out: { type: "string" },
      limit: { type: "string", default: "10" },
    },
  });
  if (!values.out) {
    throw new Error(
      "Usage: node scripts/stage-app-assets.mjs --out <dir> (--github-repo <owner/repo> [--limit 10] | --web <dir> | --archive <file>) --tag <vX.Y.Z>",
    );
  }
  const outDir = resolve(values.out);
  if (!values.tag || !isReleaseVersion(values.tag)) {
    throw new Error("--tag must be a stable release tag like v3.2.0");
  }
  if (values["github-repo"]) {
    const limit = Number.parseInt(values.limit, 10);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30) {
      throw new Error("--limit must be an integer between 1 and 30");
    }
    stageFromGithubReleases(values["github-repo"], outDir, limit, { requiredTag: values.tag });
  } else if (values.web || values.archive) {
    const targetDir = join(outDir, values.tag);
    const result = values.web
      ? stageWebAssets(resolve(values.web), targetDir, { expectedVersion: values.tag })
      : stageArchiveAssets(resolve(values.archive), targetDir, { expectedVersion: values.tag });
    if (!result) throw new Error("Source did not contain asset-integrity.json");
    console.log(
      `Staged ${values.tag}: ${result.count} verified assets (${(result.totalBytes / 1024 / 1024).toFixed(2)} MiB).`,
    );
  } else {
    throw new Error("Specify --github-repo, --web, or --archive");
  }
}
