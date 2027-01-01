import { serverReleaseNames, SERVER_PACKAGE_TARGETS } from "../scripts/server-package-targets.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const { command, notes } = vi.hoisted(() => ({
  command: vi.fn<(program: string, args: string[]) => string>(), notes: vi.fn<() => string>(),
}));
vi.mock("node:child_process", () => ({ execFileSync: command }));
vi.mock("../scripts/release-notes.mjs", () => ({ releaseNotes: notes }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => undefined }));

let activeImport: Promise<unknown> | undefined;
afterEach(async () => {
  // Vitest can time out while a script still owns process-wide mocks.
  // Wait for the fixture's finally block before another case installs mocks.
  while (activeImport) await activeImport.catch(() => {});
});

const directory = mkdtempSync(join(tmpdir(), "piik-publisher-"));
const version = "v1.0.1", revision = "a".repeat(40);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
for (const target of ["server", "server-linux-arm64", "server-windows-amd64", "windows-amd64", "linux-amd64", "linux-arm64", "darwin-arm64", "darwin-amd64", "android-universal"]) {
  const serverTarget = SERVER_PACKAGE_TARGETS.find(candidate => candidate.id === target);
  const server = serverTarget && serverReleaseNames(serverTarget);
  const artifact = server?.artifact ?? `piik-app-${target}.${target === "android-universal" ? "apk" : "zip"}`;
  writeFileSync(join(directory, artifact), target);
  writeFileSync(join(directory, `${target}.release.json`), JSON.stringify({
    schema: 2, version, revision, artifact, artifactSha256: hash(target),
    target, ...(server ? { manifest: server.manifest, manifestSha256: hash("manifest") } : {}),
  }));
  if (server) writeFileSync(join(directory, server.manifest), "manifest");
  else writeFileSync(join(directory, `${artifact}.sha256`), `${hash(target)}  ${artifact}\n`);
}
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const packageNames = readdirSync(directory).filter((name) => /\.(apk|zip|tar\.gz)$/.test(name));
const completeAssets = packageNames.map((name) => {
  const bytes = readFileSync(join(directory, name));
  return { name, state: "uploaded", size: bytes.length, digest: `sha256:${hash(bytes)}` };
});
type Release = { tag_name: string; target_commitish: string; draft: boolean;
  prerelease: boolean; body?: string; assets: typeof completeAssets };
const release = (draft: boolean): Release => ({
  tag_name: version, target_commitish: revision, draft, prerelease: false, assets: completeAssets,
});

describe("AtomGit mirror publication", () => {
  const marker = `<!-- piik-source: ${revision} -->`;
  const api = "https://api.atomgit.com/api/v5/repos/TNTcraftHIM/Piik";
  const download = `https://atomgit.com/TNTcraftHIM/Piik/releases/download/${version}/`;
  const sourceAssets = packageNames.map((name) => {
    const bytes = readFileSync(join(directory, name));
    return { name, size: bytes.length, digest: `sha256:${hash(bytes)}`, state: "uploaded" };
  });
  async function mirror(options: { existing?: "pending" | "published" | "unknown"; corrupt?: boolean;
    wrongSource?: boolean; sourceDigest?: "different" | "missing"; missing?: boolean; uploadFailure?: boolean | number;
    stale?: boolean; supersededDuringUpload?: boolean;
    downloadFault?: { remaining: number; name: "TimeoutError" | "TypeError"; file?: string };
    fault?: { method: string; remaining: number; status: number | "timeout" | "body-timeout" } } = {}) {
    const interrupted = (bytes: Uint8Array, error: Error) => {
      let started = false;
      return new Response(new ReadableStream({ pull(controller) {
        if (started) controller.error(error);
        else { started = true; controller.enqueue(bytes.slice(0, 2)); }
      } }));
    };
    const mutations: string[] = [];
    const attachments = sourceAssets
      .map(({ name, size }) => ({ name, size, browser_download_url: download + name }));
    const present = options.existing === "pending" ? attachments.slice(0, 1) : options.existing && !options.missing ? [...attachments] : [];
    let pending = options.existing !== "published";
    const source = {
      ...release(false), html_url: `https://github.com/TNTcraftHIM/Piik/releases/tag/${version}`,
      target_commitish: options.wrongSource ? "b".repeat(40) : revision,
      assets: options.sourceDigest ? sourceAssets.map(asset => ({
        ...asset, digest: options.sourceDigest === "different" ? `sha256:${"0".repeat(64)}` : undefined,
      })) : sourceAssets,
    };
    let latestReads = 0;
    command.mockImplementation((_program, args) => {
      if (args[1].endsWith("/releases/latest")) {
        latestReads++;
        if (options.stale || (options.supersededDuringUpload && latestReads > 1)) {
          return JSON.stringify({ ...source, tag_name: "v1.1.0", target_commitish: "b".repeat(40) });
        }
      } else expect(args[1]).toBe(`repos/TNTcraftHIM/Piik/releases/tags/${version}`);
      return JSON.stringify(source);
    });
    vi.stubEnv("ATOMGIT_TOKEN", "fixture-mirror-token");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith(download)) {

        expect(init?.headers).toBeUndefined();
        const file = url.slice(download.length);
        if (options.downloadFault && (!options.downloadFault.file || options.downloadFault.file === file) && options.downloadFault.remaining > 0) {
          options.downloadFault.remaining--;
          return interrupted(readFileSync(join(directory, file)), options.downloadFault.name === "TypeError"
            ? new TypeError("terminated") : new DOMException("Timed out", "TimeoutError"));
        }
        const bytes = readFileSync(join(directory, file));
        if (options.corrupt) bytes[0] = bytes[0]! ^ 1;
        return new Response(bytes);
      }
      if (url.startsWith("https://upload.example/")) {
        const name = url.slice("https://upload.example/".length);
        expect(init?.method).toBe("PUT");
        expect(init?.headers).not.toHaveProperty("PRIVATE-TOKEN");
        if (options.uploadFailure) {
          mutations.push("PUT " + name);
          if (typeof options.uploadFailure === "number") return new Response("secret signed upload URL", { status: options.uploadFailure });
          throw new Error("secret signed upload URL");
        }
        expect(hash(Buffer.from(await (init?.body as Blob).arrayBuffer()))).toBe(hash(readFileSync(join(directory, name))));
        mutations.push("PUT " + name);
        present.push(attachments.find(asset => asset.name === name)!);
        return new Response(null);
      }
      expect(init?.headers).toHaveProperty("PRIVATE-TOKEN", "fixture-mirror-token");
      expect(init?.redirect).toBe("error");
      const path = url.slice(api.length);
      const method = init?.method ?? "GET";
      if (method !== "GET") mutations.push(`${method} ${path}`);
      if (options.fault?.method === method && options.fault.remaining > 0) {
        options.fault.remaining--;
        if (options.fault.status === "timeout") throw new DOMException("Timed out", "TimeoutError");
        if (options.fault.status === "body-timeout") {
          return interrupted(new TextEncoder().encode('{"id":42}'), new DOMException("Timed out", "TimeoutError"));
        }
        return new Response(null, { status: options.fault.status });
      }
      if (path.startsWith("/releases/tags/")) return options.existing || mutations.length
        ? Response.json({ id: 42, tag_name: version, body: options.existing === "unknown" ? "unknown" : marker,
          prerelease: pending, assets: [...present] }) : new Response(null, { status: 404 });
      if (path === "") return Response.json({ private: false, default_branch: "master" });
      if (path === "/releases" && method === "POST") {
        const body = JSON.parse(String(init?.body));
        expect(body.release_status).toBe("pre");
        expect(body.target_commitish).toBe("master");
        expect(body.body).toContain(marker);
        return Response.json({ ...body, prerelease: true, assets: [] });
      }
      if (path.includes("/upload_url?") && method === "GET") {
        const name = new URL(url).searchParams.get("file_name")!;
        return Response.json({ url: "https://upload.example/" + name, headers: { "Content-Type": "application/octet-stream" } });
      }
      if (path === `/releases/${version}` && method === "PATCH") {
        const body = JSON.parse(String(init?.body));
        expect(body.release_status).toBe("latest");
        pending = false;
        return Response.json({ ...body, prerelease: false, assets: present });
      }
      throw new Error(`Unexpected mirror request: ${method} ${path}`);
    }));
    const argv = process.argv;
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [process.execPath, "mirror-release.mjs", directory, version, revision];
    vi.resetModules();
    let failure: string | undefined;
    try {
      const script = "../scripts/mirror-release.mjs";
      activeImport = import(script);
      await activeImport;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      process.argv = argv;
      output.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      activeImport = undefined;
    }
    return { mutations, failure };
  }

  it("copies original packages without mirrored source lookups, verifies anonymous downloads and marks stable last", async () => {
    const result = await mirror();
    expect(result.failure).toBeUndefined();
    expect(result.mutations[0]).toBe("POST /releases");
    expect(result.mutations.at(-1)).toBe(`PATCH /releases/${version}`);
    expect(result.mutations.filter((value) => value.startsWith("PUT "))).toHaveLength(sourceAssets.length);
  });

  it("resumes pending uploads and leaves complete stable releases unchanged", async () => {
    const pending = await mirror({ existing: "pending" });
    expect(pending.failure).toBeUndefined();
    expect(pending.mutations.filter((value) => value.startsWith("PUT "))).toHaveLength(sourceAssets.length - 1);
    expect(await mirror({ existing: "published" })).toEqual({ mutations: [], failure: undefined });
  });

  it("prevents stale creation or completion while allowing existing stable verification", async () => {
    for (const existing of [undefined, "pending"] as const) {
      const result = await mirror({ existing, stale: true });
      expect(result.failure).toContain("Only the latest GitHub release");
      expect(result.mutations).toEqual([]);
    }
    const superseded = await mirror({ existing: "pending", supersededDuringUpload: true });
    expect(superseded.failure).toContain("Only the latest GitHub release");
    expect(superseded.mutations).not.toContain(`PATCH /releases/${version}`);
    expect(await mirror({ existing: "published", stale: true })).toEqual({ mutations: [], failure: undefined });
  });

  it.each([503, "timeout", "body-timeout"] as const)("retries transient read failures (%s) within a fixed bound", async (status) => {
    const fault = { method: "GET", remaining: 2, status };
    expect((await mirror({ existing: "published", fault })).failure).toBeUndefined();
    expect(fault.remaining).toBe(0);
    fault.remaining = 4;
    expect((await mirror({ fault })).failure).toBeDefined();
    expect(fault.remaining).toBe(1);
  });

  it.each(["TimeoutError", "TypeError"] as const)("restarts interrupted downloads from byte zero (%s)", async (name) => {
    const downloadFault = { remaining: 2, name, file: sourceAssets[0]!.name };
    expect((await mirror({ existing: "published", downloadFault })).failure).toBeUndefined();
    downloadFault.remaining = 4;
    const failed = await mirror({ downloadFault });
    expect(failed.failure).toBeDefined();
    expect(downloadFault.remaining).toBe(1);
    expect(failed.mutations).not.toContain(`PATCH /releases/${version}`);
  });

  it("does not repeat forbidden reads or ambiguous writes", async () => {
    const denied = { method: "GET", remaining: 2, status: 403 };
    expect((await mirror({ fault: denied })).failure).toContain("HTTP 403");
    expect(denied.remaining).toBe(1);
    for (const status of ["timeout", "body-timeout"] as const) {
      const write = { method: "POST", remaining: 2, status };
      const result = await mirror({ fault: write });
      expect(result.failure).toBeDefined();
      expect(result.mutations).toEqual(["POST /releases"]);
      expect(write.remaining).toBe(1);
    }
  });

  it.each([{ wrongSource: true }, { existing: "unknown" as const }])
    ("rejects mismatched provenance before mirror writes: %j", async (options) => {
      const result = await mirror(options);
      expect(result.failure).toBeDefined();
      expect(result.mutations).toEqual([]);
    });

  it.each(["different", "missing"] as const)("rejects a %s GitHub digest before mirror writes", async sourceDigest => {
    const result = await mirror({ sourceDigest });
    expect(result.failure).toContain("GitHub attachment checksum mismatch or unavailable");
    expect(result.mutations).toEqual([]);
  });

  it.each([true, 403, 413, 503])("reports safe upload diagnostics without retrying PUT (%s)", async (uploadFailure) => {
    const result = await mirror({ uploadFailure });
    const puts = result.mutations.filter(value => value.startsWith("PUT "));
    expect(result.failure).toContain(typeof uploadFailure === "number" ? "HTTP " + uploadFailure : "network or response failure");
    expect(puts).toHaveLength(sourceAssets.length);
    expect(new Set(puts).size).toBe(sourceAssets.length);
    expect(result.failure).toContain("rerun to inventory before retry");
    expect(result.failure).not.toContain("secret signed");
    expect(result.mutations).not.toContain(`PATCH /releases/${version}`);
  });

  it("does not publish a corrupt upload or repair a published missing file", async () => {
    const corrupt = await mirror({ corrupt: true });
    expect(corrupt.failure).toContain("Mirror attachment checksum mismatch");
    expect(corrupt.mutations).not.toContain(`PATCH /releases/${version}`);
    const incomplete = await mirror({ existing: "published", missing: true });
    expect(incomplete.failure).toContain("corrected new version");
    expect(incomplete.mutations).toEqual([]);
  });
});

async function publish(releases: Release[], tag: "absent" | "annotated" | "wrong" | "api-error",
  failureAt?: "notes" | "create" | "upload" | "digest" | "extra" | "still-draft" | "missing-asset", inspectBody?: (body: string) => void) {
  const mutations: string[][] = [];
  const copy = "### 更新\n\n- Share `windows` and $literal text.\n";
  let notesPath: string | undefined;
  notes.mockReset().mockImplementation(() => {
    if (failureAt === "notes") throw new Error("Missing release notes");
    return copy;
  });
  let published = releases.some((item) => item.tag_name === version && !item.draft);
  command.mockImplementation((_program, args) => {
    if (args[0] === "release") {
      mutations.push(args);
      if (args.includes("--notes-file")) {
        notesPath = args[args.indexOf("--notes-file") + 1];
        const body = readFileSync(notesPath, "utf8");
        if (args[1] === "create") expect(body.startsWith(copy)).toBe(true);
        expect(body).toContain(`<summary>构建与校验 / Build and checksums</summary>`);
        expect(body).toContain(`/commit/${revision})`);
        for (const name of packageNames) {
          expect(body).toContain(`${hash(readFileSync(join(directory, name)))}  ${name}\n`);
        }
        expect(body).not.toMatch(/\.release\.json|\.zip\.sha256|\.manifest\.tsv/);
        expect(args).not.toContain("--generate-notes");
        inspectBody?.(body);
        if (failureAt === "create") throw new Error("GitHub create failed");
      }
      if (args[1] === "edit" && args.includes("--draft=false")) {
        published = true;
        const current = releases.find(item => item.tag_name === version)!;
        current.draft = failureAt === "still-draft";
        if (failureAt === "missing-asset") current.assets.pop();
      }
      if (args[1] === "upload") {
        expect(args.slice(args.indexOf("--clobber") + 1).sort())
          .toEqual(packageNames.map((name) => join(directory, name)).sort());
        if (failureAt === "upload") throw new Error("GitHub upload failed");
        const assets = completeAssets.map(asset => {
          const bytes = readFileSync(join(directory, asset.name));
          return { ...asset, size: bytes.length, digest: `sha256:${hash(bytes)}` };
        });
        if (failureAt === "digest") assets[0].digest = "bad";
        if (failureAt === "extra") assets.push({ ...assets[0], name: "obsolete.zip" });
        releases = [...releases.filter(item => item.tag_name !== version), { ...release(true), assets }];
      }
      return "";
    }
    if (args[1].includes("/matching-refs/")) {
      if (tag === "api-error") throw new Error("GitHub lookup failed");
      return JSON.stringify(tag === "absent" && !published ? [] : [{
        ref: `refs/tags/${version}`, object: tag === "annotated"
          ? { type: "tag", sha: "c".repeat(40) }
          : { type: "commit", sha: tag === "wrong" ? "b".repeat(40) : revision },
      }]);
    }
    if (args[1].includes("/git/tags/")) return JSON.stringify({ object: { type: "commit", sha: revision } });
    if (args[1].includes("/releases?")) return releases.map((item) => JSON.stringify(item)).join("\n");
    throw new Error(`Unexpected command: ${args.join(" ")}`);
  });
  const argv = process.argv;
  const exited = Symbol("successful exit");
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw exited; });
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  process.argv = [process.execPath, "publish-release.mjs", directory, version, revision];
  vi.resetModules();
  let failure: string | undefined;
  try {
    const script = "../scripts/publish-release.mjs";
    activeImport = import(script);
    await activeImport;
  } catch (error) {
    if (error !== exited) failure = error instanceof Error ? error.message : String(error);
  } finally {
    process.argv = argv;
    exit.mockRestore();
    output.mockRestore();
    activeImport = undefined;
    if (notesPath) expect(existsSync(notesPath)).toBe(false);
  }
  return { failure, mutations };
}

describe("publisher recovery", () => {
  it("rejects a matching prerelease without changing it", async () => {
    const result = await publish([{ ...release(false), prerelease: true }], "annotated");
    expect(result.failure).toContain("prerelease");
    expect(result.mutations).toEqual([]);
  });

  it.each(["digest", "extra"] as const)("keeps a draft with a bad %s attachment unpublished", async fault => {
    const result = await publish([], "absent", fault);
    expect(result.failure).toContain("Draft attachments");
    expect(result.mutations.some(args => args.includes("--draft=false"))).toBe(false);
  });

  it.each(["still-draft", "missing-asset"] as const)("requires publication confirmation after %s", async fault => {
    const result = await publish([], "absent", fault);
    expect(result.failure).toMatch(/stable release|incomplete/);
    expect(result.mutations.some(args => args.includes("--draft=false"))).toBe(true);
  });

  it.each(["wrong", "api-error"] as const)("stops before mutations for %s tag lookup", async (tag) => {
    const result = await publish([release(true)], tag);
    expect(result.failure).toMatch(/different source revision|lookup failed/);
    expect(result.mutations).toEqual([]);
  });

  it("accepts annotated tags and preserves a newer stable release when resuming an older draft", async () => {
    const result = await publish([release(true), { ...release(false), tag_name: "v1.1.0" }], "annotated");
    expect(result.failure).toBeUndefined();
    expect(result.mutations.find((args) => args.includes("--draft=false"))).toContain("--latest=false");
  });

  it("refreshes draft checksums after rebuilding the same SHA while retaining reviewed prose", async () => {
    let draftBody = "";
    const initial = await publish([], "absent", "upload", body => { draftBody = body; });
    expect(initial.failure).toBe("GitHub upload failed");
    const names = ["piik-app-windows-amd64.zip", "windows-amd64.release.json", "piik-app-windows-amd64.zip.sha256"];
    const original = names.map(name => readFileSync(join(directory, name)));
    const oldDigest = hash(original[0]!);
    const newBytes = Buffer.from("rebuilt Windows archive at the same source SHA");
    const newDigest = hash(newBytes);
    try {
      writeFileSync(join(directory, names[0]!), newBytes);
      writeFileSync(join(directory, names[1]!), JSON.stringify({
        ...JSON.parse(original[1]!.toString()), artifactSha256: newDigest,
      }));
      writeFileSync(join(directory, names[2]!), `${newDigest}  ${names[0]}\n`);
      const reviewed = `Owner-edited introduction\n\n${draftBody}\nOwner-edited final note`;
      let updated = "";
      const resumed = await publish([{ ...release(true), body: reviewed }], "annotated", undefined,
        body => { updated = body; });
      expect(resumed.failure).toBeUndefined();
      expect(notes).not.toHaveBeenCalled();
      expect(updated).toBe(reviewed.replace(oldDigest, newDigest));
      expect(updated.match(/piik-build-checksums:start/g)).toHaveLength(1);
      const published = await publish([{ ...release(false), body: reviewed }], "annotated");
      expect(published.failure).toContain("publish a new version");
      expect(published.mutations).toEqual([]);
    } finally {
      names.forEach((name, index) => writeFileSync(join(directory, name), original[index]!));
    }
  });

  it("rejects ambiguous draft checksum sections before modifying a release", async () => {
    const result = await publish([{ ...release(true), body: "Reviewed text\n<!-- piik-build-checksums:start -->" }], "annotated");
    expect(result.failure).toContain("ambiguous");
    expect(result.mutations).toEqual([]);
  });

  it("creates a new release without a pre-existing tag and verifies the resulting tag", async () => {
    const result = await publish([], "absent");
    expect(result.failure).toBeUndefined();
    expect(result.mutations.find((args) => args[1] === "create")).toContain(revision);
    expect(result.mutations.find((args) => args[1] === "edit")).toContain("--latest=true");
  });

  it("rejects missing public copy before writes and removes temporary notes after a failed create", async () => {
    expect(await publish([], "absent", "notes")).toEqual({ failure: "Missing release notes", mutations: [] });
    const failed = await publish([], "absent", "create");
    expect(failed.failure).toBe("GitHub create failed");
    expect(failed.mutations).toHaveLength(1);
    expect(failed.mutations[0][1]).toBe("create");
  });

  it("leaves complete published releases unchanged and rejects incomplete published releases", async () => {
    const complete = await publish([release(false)], "annotated");
    expect(complete).toEqual({ failure: undefined, mutations: [] });
    const changed = await publish([{ ...release(false), assets: completeAssets.map((asset, i) =>
      i === 0 ? { ...asset, digest: `sha256:${"0".repeat(64)}` } : asset) }], "annotated");
    expect(changed.failure).toContain("publish a new version");
    expect(changed.mutations).toEqual([]);
    const incomplete = await publish([{ ...release(false), assets: completeAssets.slice(1) }], "annotated");
    expect(incomplete.failure).toContain("publish a new version");
    expect(incomplete.mutations).toEqual([]);
  });
});

it("builds only absent Apps and stops on an unusable same-name attachment", async () => {
  const output = join(directory, "targets.txt");
  vi.stubEnv("MISSING_APPS", "true");
  vi.stubEnv("GITHUB_OUTPUT", output);
  const name = "piik-app-windows-amd64.zip";
  const latest = release(false);
  command.mockImplementation(program => program === "gh" ? JSON.stringify(latest) : revision);
  const select = async () => {
    vi.resetModules();
    writeFileSync(output, "");
    const script = "../scripts/release-app-targets.mjs";
    await import(script);
    return JSON.parse(readFileSync(output, "utf8").split("apps=")[1]);
  };
  try {
    expect(await select()).toEqual([]);
    latest.assets = completeAssets.filter(asset => asset.name !== name);
    expect(await select()).toEqual([{ target: "windows-amd64", runner: "windows-latest" }]);
    latest.assets.push({ name, state: "starter", size: 0, digest: "" });
    await expect(select()).rejects.toThrow("incomplete App attachment");
    latest.prerelease = true;
    await expect(select()).rejects.toThrow("published release");
  } finally {
    vi.unstubAllEnvs();
  }
});
