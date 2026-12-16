import { describe, expect, it } from "vitest";
import { mirrorPackages, parseMirrorConcurrency } from "../scripts/mirror-release.mjs";

function makeFiles(names: string[]) {
  return names.map((name, i) => ({ name, size: 100 + i, sha256: `sha-${name}`, path: `/tmp/${name}` }));
}

describe("mirror-release parallelization", () => {
  it("validates bounded concurrency configuration", () => {
    expect(parseMirrorConcurrency(undefined)).toBe(4);
    expect(parseMirrorConcurrency("")).toBe(4);
    expect(parseMirrorConcurrency("1")).toBe(1);
    expect(parseMirrorConcurrency("6")).toBe(6);
    expect(() => parseMirrorConcurrency("0")).toThrow(/between 1 and 6/);
    expect(() => parseMirrorConcurrency("7")).toThrow(/between 1 and 6/);
    expect(() => parseMirrorConcurrency("abc")).toThrow(/between 1 and 6/);
  });

  it("uploads missing packages with bounded concurrency and verifies all after one refresh", async () => {
    const files = makeFiles(["a.apk", "b.zip", "c.zip", "d.zip", "e.zip", "f.tgz"]);
    const remote = new Map<string, { name: string; browser_download_url: string }>();
    remote.set("f.tgz", { name: "f.tgz", browser_download_url: "https://atomgit.com/f.tgz" });

    let inFlight = 0;
    let maxInFlight = 0;
    let refreshes = 0;
    const uploaded: string[] = [];
    const verified: string[] = [];

    await mirrorPackages({
      files,
      existingAttachments: [...remote.values()],
      canUpload: true,
      concurrency: 3,
      uploadFile: async (file: { name: string }) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        uploaded.push(file.name);
        remote.set(file.name, { name: file.name, browser_download_url: `https://atomgit.com/${file.name}` });
        inFlight--;
      },
      refreshAttachments: async () => {
        refreshes++;
        return [...remote.values()];
      },
      verifyFile: async (asset: { name: string }, file: { name: string }) => {
        expect(asset.name).toBe(file.name);
        verified.push(file.name);
      },
    });

    expect(maxInFlight).toBe(3);
    expect(refreshes).toBe(1);
    expect(uploaded.sort()).toEqual(["a.apk", "b.zip", "c.zip", "d.zip", "e.zip"]);
    expect(verified.sort()).toEqual(["a.apk", "b.zip", "c.zip", "d.zip", "e.zip", "f.tgz"]);
  });

  it("finishes remaining uploads and verifications when one package times out, then fails before promotion", async () => {
    const files = makeFiles(["a.apk", "b.zip", "c.zip", "d.zip"]);
    const remote = new Map<string, { name: string; browser_download_url: string }>();
    const verified: string[] = [];

    await expect(mirrorPackages({
      files,
      existingAttachments: [],
      canUpload: true,
      concurrency: 2,
      uploadFile: async (file: { name: string }) => {
        await new Promise((r) => setTimeout(r, 10));
        if (file.name === "a.apk") {
          throw new Error("AtomGit attachment upload failed: a.apk (timeout)");
        }
        remote.set(file.name, { name: file.name, browser_download_url: `https://atomgit.com/${file.name}` });
      },
      refreshAttachments: async () => [...remote.values()],
      verifyFile: async (_asset: { name: string }, file: { name: string }) => {
        verified.push(file.name);
      },
    })).rejects.toThrow(/1\/4 failed.*a\.apk.*timeout/s);

    expect([...remote.keys()].sort()).toEqual(["b.zip", "c.zip", "d.zip"]);
    expect(verified.sort()).toEqual(["b.zip", "c.zip", "d.zip"]);
  });

  it("refuses uploading to an already-published incomplete mirror", async () => {
    const files = makeFiles(["a.apk", "b.zip"]);
    await expect(mirrorPackages({
      files,
      existingAttachments: [{ name: "a.apk", browser_download_url: "https://atomgit.com/a.apk" }],
      canUpload: false,
      uploadFile: async () => { throw new Error("should not upload"); },
      refreshAttachments: async () => [],
      verifyFile: async () => {},
    })).rejects.toThrow(/Published mirror is incomplete/);
  });

  it("rejects duplicate existing attachments before uploading", async () => {
    const files = makeFiles(["a.apk"]);
    await expect(mirrorPackages({
      files,
      existingAttachments: [
        { name: "a.apk", browser_download_url: "https://atomgit.com/a.apk" },
        { name: "a.apk", browser_download_url: "https://atomgit.com/a.apk" },
      ],
      canUpload: true,
      uploadFile: async () => { throw new Error("should not upload"); },
      refreshAttachments: async () => [],
      verifyFile: async () => {},
    })).rejects.toThrow(/Duplicate mirror attachment: a\.apk/);
  });
});
