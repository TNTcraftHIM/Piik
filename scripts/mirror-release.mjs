import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readReleaseArtifacts } from "./release-artifacts.mjs";
import { prepareMirrorRelease, mirrorReleaseBody } from "./release-mirror-prepare.mjs";

const repository = "TNTcraftHIM/Piik";
const api = `https://api.atomgit.com/api/v5/repos/${repository}`;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 6;

export function parseMirrorConcurrency(raw = process.env.PIIK_MIRROR_CONCURRENCY) {
  if (raw === undefined || raw === "") return DEFAULT_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CONCURRENCY) {
    throw new Error(`PIIK_MIRROR_CONCURRENCY must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }
  return parsed;
}

async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  }));
}

export async function mirrorPackages({
  files,
  existingAttachments,
  canUpload,
  uploadFile,
  refreshAttachments,
  verifyFile,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  if (!Array.isArray(existingAttachments)) throw new Error("Unexpected mirror attachment list");
  const missing = [];
  for (const file of files) {
    const matches = existingAttachments.filter((asset) => asset.name === file.name);
    if (matches.length > 1) throw new Error("Duplicate mirror attachment: " + file.name);
    if (matches.length === 0) missing.push(file);
  }
  if (missing.length > 0 && !canUpload) {
    throw new Error("Published mirror is incomplete; publish a corrected new version");
  }

  const failures = [];
  const failedUploads = new Set();
  let uploadedCount = 0;

  // Upload independent packages concurrently without shared release writes;
  // a slow or timed-out transfer must not block the remaining packages.
  if (missing.length > 0) {
    await runPool(missing, concurrency, async (file) => {
      try {
        await uploadFile(file);
        uploadedCount++;
      } catch (error) {
        failedUploads.add(file.name);
        failures.push(`${file.name}: ${error?.message ?? String(error)}`);
      }
    });
  }

  const currentAttachments = uploadedCount > 0 ? await refreshAttachments() : existingAttachments;
  if (!Array.isArray(currentAttachments)) throw new Error("Unexpected mirror attachment list");

  const toVerify = [];
  for (const file of files) {
    if (failedUploads.has(file.name)) continue;
    const matches = currentAttachments.filter((asset) => asset.name === file.name);
    if (matches.length > 1) {
      failures.push(`${file.name}: Duplicate mirror attachment: ${file.name}`);
      continue;
    }
    if (!matches[0]) {
      failures.push(`${file.name}: Mirror attachment missing after upload`);
      continue;
    }
    toVerify.push({ file, uploaded: matches[0] });
  }

  if (toVerify.length > 0) {
    await runPool(toVerify, concurrency, async ({ file, uploaded }) => {
      try {
        await verifyFile(uploaded, file);
      } catch (error) {
        failures.push(`${file.name}: ${error?.message ?? String(error)}`);
      }
    });
  }

  if (failures.length > 0) {
    throw new Error(`AtomGit mirror incomplete (${failures.length}/${files.length} failed); release stays prerelease:\n- ${failures.join("\n- ")}`);
  }
}

async function main() {
  const [directory, version, revision, option] = process.argv.slice(2);
  if (option && option !== "--dry-run") {
    throw new Error("Use mirror-release.mjs <artifacts> <version> <full-SHA> [--dry-run]");
  }
  const { files } = readReleaseArtifacts(directory, version, revision);
  const token = process.env.ATOMGIT_TOKEN?.trim();
  const concurrency = parseMirrorConcurrency();

  function requireLatestSource() {
    const latest = JSON.parse(execFileSync("gh", ["api", `repos/${repository}/releases/latest`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }));
    if (latest.tag_name !== version || latest.target_commitish !== revision ||
        latest.draft !== false || latest.prerelease !== false) {
      throw new Error("Only the latest GitHub release may create or complete an AtomGit mirror");
    }
  }

  async function fetchResponse(url, options, timeout, consume) {
    const attempts = (options.method ?? "GET") === "GET" ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      const signal = AbortSignal.timeout(timeout);
      let response;
      try {
        response = await fetch(url, { ...options, signal });
        // Receiving headers is not a completed read. Keep JSON decoding and the
        // entire anonymous package/hash verification inside the same retry bound.
        if (attempt === attempts || ![408, 429, 500, 502, 503, 504].includes(response.status)) {
          return await consume(response);
        }
      } catch (error) {
        if (attempt === attempts || !(signal.aborted || error instanceof TypeError || error?.name === "TimeoutError")) {
          throw new Error(`AtomGit ${options.method ?? "GET"} ${new URL(url).pathname}: ${error.message}`);
        }
      } finally {
        if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
      }
      console.log(`Retry AtomGit read ${new URL(url).pathname}: ${attempt + 1}/${attempts}`);
      await delay(attempt * 1_000);
    }
  }

  async function request(path, method = "GET", body) {
    console.log(`AtomGit ${method} ${path}`);
    // A timed-out upload may already exist. Retry only reads; a script rerun
    // reconciles attachment identities before any subsequent write.
    return fetchResponse(api + path, {
      method, redirect: "error",
      headers: { Accept: "application/json", "PRIVATE-TOKEN": token,
        ...(!body ? {} : { "Content-Type": "application/json" }) },
      body: body ? JSON.stringify(body) : undefined,
    }, 20_000, async response => {
      if (response.status === 404 && method === "GET") return null;
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        const message = typeof detail?.message === "string" ? detail.message
          : typeof detail?.error_message === "string" ? detail.error_message
          : typeof detail?.error === "string" ? detail.error : "";
        throw new Error(`HTTP ${response.status}${message ? `: ${message.replaceAll(token, "[redacted]").slice(0, 500)}` : ""}`);
      }
      return response.json();
    });
  }

  // Verify anonymously: credentials are never forwarded to attachment redirects.
  async function verifyDownload(uploaded, file) {
    const expectedURL = `https://atomgit.com/${repository}/releases/download/${version}/${file.name}`;
    if (uploaded?.name !== file.name || uploaded.browser_download_url !== expectedURL) {
      throw new Error(`Mirror attachment metadata mismatch: ${file.name}`);
    }
    const startedAt = Date.now();
    console.log(`Verify AtomGit package: ${file.name} (${file.size} bytes)`);
    await fetchResponse(expectedURL, {}, 180_000, async response => {
      if (!response.ok || !response.body) throw new Error(`Mirror attachment is not anonymously downloadable: ${file.name}`);
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > file.size) throw new Error(`Mirror attachment size mismatch: ${file.name}`);
        hash.update(chunk);
      }
      if (size !== file.size || hash.digest("hex") !== file.sha256) {
        throw new Error(`Mirror attachment checksum mismatch: ${file.name}`);
      }
    });
    console.log(`Verified AtomGit package: ${file.name} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
  }

  async function uploadPackage(file) {
    const startedAt = Date.now();
    console.log(`Upload AtomGit package: ${file.name} (${file.size} bytes)`);
    const upload = await request("/releases/" + version + "/upload_url?file_name=" + encodeURIComponent(file.name));
    if (!upload || typeof upload.url !== "string" || new URL(upload.url).protocol !== "https:" ||
        !upload.headers || typeof upload.headers !== "object") throw new Error("Invalid attachment upload response");
    // Signed locations and callback headers are credentials; never log them.
    let response;
    try {
      // Single cross-border uploads can take several minutes before verification.
      response = await fetch(upload.url, { method: "PUT", redirect: "error", headers: upload.headers,
        body: await openAsBlob(file.path), signal: AbortSignal.timeout(600_000) });
      if (!response.ok) throw new Error("HTTP " + response.status);
      await response.arrayBuffer();
    } catch (error) {
      const reason = response && !response.ok ? "HTTP " + response.status :
        error?.name === "TimeoutError" ? "timeout" : "network or response failure";
      throw new Error("AtomGit attachment upload failed: " + file.name + " (" + reason + "); rerun to inventory before retry");
    }
    console.log(`Uploaded AtomGit package: ${file.name} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
  }

  if (option === "--dry-run") {
    console.log(JSON.stringify({ version, revision, concurrency, files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) }));
    return;
  }

  if (!token) throw new Error("ATOMGIT_TOKEN must be supplied by the publisher's environment");
  const source = JSON.parse(execFileSync("gh", ["api", `repos/${repository}/releases/tags/${version}`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  if (source.draft !== false || source.prerelease !== false || source.tag_name !== version || source.target_commitish !== revision ||
      source.html_url !== `https://github.com/${repository}/releases/tag/${version}`) {
    throw new Error("Only an already-published matching GitHub stable release can be mirrored");
  }
  // Compare every byte identity with GitHub before creating or changing the mirror.
  for (const file of files) {
    const asset = source.assets.find((asset) => asset.name === file.name);
    if (asset?.state !== "uploaded" || asset.size !== file.size || asset.digest !== `sha256:${file.sha256}`) {
      throw new Error(`GitHub attachment checksum mismatch or unavailable: ${file.name}`);
    }
  }
  const existing = await request(`/releases/tags/${encodeURIComponent(version)}`);
  if (!existing || existing.prerelease) requireLatestSource();
  let release = await prepareMirrorRelease(source, request, existing);
  const body = mirrorReleaseBody(source);

  await mirrorPackages({
    files,
    existingAttachments: release.assets,
    canUpload: Boolean(release.prerelease),
    uploadFile: uploadPackage,
    refreshAttachments: async () => {
      release = await request("/releases/tags/" + encodeURIComponent(version));
      return release?.assets;
    },
    verifyFile: verifyDownload,
    concurrency,
  });

  // Keep incomplete attachment sets out of stable update checks.
  if (release.prerelease) {
    // Uploads may take minutes; a newer GitHub release must not be displaced.
    requireLatestSource();
    const completed = await request(`/releases/${version}`, "PATCH", {
      tag_name: version, name: source.name || `Piik ${version}`, body, release_status: "latest",
    });
    if (completed.prerelease !== false || completed.tag_name !== version) {
      throw new Error("AtomGit did not confirm the completed stable mirror");
    }
  }
  console.log(`Verified AtomGit mirror ${version} from ${revision} (${files.length} attachments, concurrency=${concurrency}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
