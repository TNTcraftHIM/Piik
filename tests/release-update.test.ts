import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  checkReleaseUpdate, DEFAULT_RELEASE_API_URL, MIRROR_RELEASE_API_URL,
  parseMirrorReleaseMetadata, parseReleaseMetadata, releaseUpdateNotice,
} from "../src/client/lib/release-update";
import mirrorReleases from "./fixtures/mirror-releases.json";
import headlineFixtures from "./fixtures/release-headlines.json";
import { splitReleaseHeadline } from "../src/shared/release-headline.mjs";

const currentRevision = "a".repeat(40);
const latestRevision = "b".repeat(40);
const release = {
  tag_name: "v1.2.0",
  target_commitish: latestRevision,
  html_url: "https://github.com/TNTcraftHIM/Piik/releases/tag/v1.2.0",
};
const packageAsset = (target: string, suffix = "") => {
  const name = `piik-app-${target}${suffix}.zip`;
  return { name, size: 1024, state: "uploaded",
    browser_download_url: `https://github.com/TNTcraftHIM/Piik/releases/download/${release.tag_name}/${name}` };
};

describe("App release update notice", () => {
  it("keeps an App operation's notes on its exact version and revision when latest changes", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      expect(String(input)).toBe(DEFAULT_RELEASE_API_URL.replace(/latest$/, "tags/v1.2.0"));
      return Response.json({ ...release, body: "Notes for the downloaded version" });
    });
    await expect(checkReleaseUpdate({ version: "v1.0.0", revision: currentRevision }, {
      fetchImpl, release: { version: "v1.2.0", revision: latestRevision },
    })).resolves.toMatchObject({ version: "v1.2.0", revision: latestRevision, body: "Notes for the downloaded version" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never substitutes another build's notes for a pinned operation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (String(input).includes("api.github.com")) return Response.json({ ...release, target_commitish: "c".repeat(40) });
      expect(String(input)).toBe(`${MIRROR_RELEASE_API_URL}/tags/v1.2.0`);
      return Response.json({ ...release, prerelease: false, body: `Wrong build\n<!-- piik-source: ${"c".repeat(40)} -->` });
    });
    await expect(checkReleaseUpdate({ version: "v1.0.0", revision: currentRevision }, {
      fetchImpl, release: { version: "v1.2.0", revision: latestRevision },
    })).resolves.toBeNull();
    fetchImpl.mockImplementation(async input => String(input).includes("api.github.com") ? new Response(null, { status: 503 })
      : Response.json({ ...release, prerelease: false, body: `Pinned notes\n<!-- piik-source: ${latestRevision} -->` }));
    await expect(checkReleaseUpdate({ version: "v1.0.0", revision: currentRevision }, {
      fetchImpl, release: { version: "v1.2.0", revision: latestRevision },
    })).resolves.toMatchObject({ version: "v1.2.0", revision: latestRevision });
  });
  it.each(headlineFixtures)("keeps the shared authored headline across release providers: $body", ({ body, headline }) => {
    expect(splitReleaseHeadline(body).headline).toEqual(headline);
    const expected = headline ?? undefined;
    const github = parseReleaseMetadata({ ...release, body });
    const mirror = parseMirrorReleaseMetadata({ ...release, prerelease: false,
      body: `${body}\n\n<!-- piik-source: ${latestRevision} -->` });
    expect(github?.body).toBe(body);
    expect(mirror?.body).toBe(`${body}\n\n<!-- piik-source: ${latestRevision} -->`);
    for (const parsed of [github, mirror]) {
      expect(parsed?.headline).toEqual(expected);
      expect(parsed && releaseUpdateNotice({ version: "v1.1.0", revision: currentRevision }, parsed))
        .toMatchObject({ kind: "update-available", version: release.tag_name, body: parsed?.body });
    }
  });

  it("reads publication time without making optional metadata an update prerequisite", () => {
    expect(parseReleaseMetadata({ ...release, published_at: "2026-10-01T12:34:56Z" }))
      .toMatchObject({ version: release.tag_name, publishedAt: "2026-10-01T12:34:56.000Z" });
    for (const published_at of [undefined, null, 0, "0", "not-a-date", "2026-99-99T00:00:00Z"]) {
      const parsed = parseReleaseMetadata({ ...release, published_at });
      expect(parsed?.version).toBe(release.tag_name);
      expect(parsed?.publishedAt).toBeUndefined();
    }
  });

  it.each(["windows-amd64", "darwin-arm64", "darwin-amd64", "linux-amd64", "linux-arm64"])("links the published %s ZIP without downloading it during the check", async (packageTarget) => {
    const assets = ["windows-amd64", "darwin-arm64", "darwin-amd64", "linux-amd64", "linux-arm64"].map(target => packageAsset(target));
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...release, assets }));
    await expect(checkReleaseUpdate({ version: "v1.1.0", revision: currentRevision }, { fetchImpl, packageTarget }))
      .resolves.toMatchObject({ kind: "update-available", version: release.tag_name,
        releaseURL: release.html_url,
        url: assets.find(asset => asset.name === `piik-app-${packageTarget}.zip`)!.browser_download_url });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toBe(DEFAULT_RELEASE_API_URL);
  });

  it("uses a listed older SHA-suffixed ZIP and prefers the fixed name when both exist", () => {
    const older = packageAsset("windows-amd64", `-${latestRevision.slice(0, 7)}`);
    expect(parseReleaseMetadata({ ...release, assets: [older] }, "windows-amd64")?.url)
      .toBe(older.browser_download_url);
    const current = packageAsset("windows-amd64");
    expect(parseReleaseMetadata({ ...release, assets: [older, current] }, "windows-amd64")?.url)
      .toBe(current.browser_download_url);
  });

  it("selects the Android APK from either release provider", () => {
    const name = "piik-app-android-universal.apk";
    const asset = { name, size: 1024, state: "uploaded",
      browser_download_url: `https://github.com/TNTcraftHIM/Piik/releases/download/${release.tag_name}/${name}` };
    expect(parseReleaseMetadata({ ...release, assets: [asset] }, "android-universal")?.url)
      .toBe(asset.browser_download_url);
    const mirrorAsset = { name, type: "attach",
      browser_download_url: `https://atomgit.com/TNTcraftHIM/Piik/releases/download/${release.tag_name}/${name}` };
    expect(parseMirrorReleaseMetadata({ tag_name: release.tag_name, prerelease: false,
      body: `<!-- piik-source: ${latestRevision} -->`, assets: [mirrorAsset] }, "android-universal")?.url)
      .toBe(mirrorAsset.browser_download_url);
  });

  it("keeps the release page when a matching safe ZIP is missing, without trying another provider", async () => {
    const asset = packageAsset("windows-amd64");
    for (const assets of [[], [packageAsset("linux-amd64")], [packageAsset("windows-amd64", "-aaaaaaa")],
      [{ ...asset, state: "new" }], [{ ...asset, size: 0 }], [{ ...asset, size: undefined }], [asset, asset],
      [{ ...asset, browser_download_url: asset.browser_download_url.replace("github.com", "evil.example") }],
      [{ ...asset, browser_download_url: asset.browser_download_url.replace("v1.2.0", "v1.1.0") }],
    ]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...release, assets }));
      await expect(checkReleaseUpdate({ version: "v1.1.0", revision: currentRevision },
        { fetchImpl, packageTarget: "windows-amd64" })).resolves.toMatchObject({ url: release.html_url });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    expect(parseReleaseMetadata({ ...release, assets: [asset] }, "windows-386")?.url).toBe(release.html_url);
    expect(parseReleaseMetadata({ ...release, assets: [asset] })?.url).toBe(release.html_url);
  });

  it.each(["windows-amd64", "darwin-arm64", "darwin-amd64", "linux-amd64", "linux-arm64"])("uses a listed mirror %s ZIP only after the existing primary check fails", async (packageTarget) => {
    const name = `piik-app-${packageTarget}.zip`;
    const mirrorAsset = { name, type: "attach",
      browser_download_url: `https://atomgit.com/TNTcraftHIM/Piik/releases/download/${release.tag_name}/${name}` };
    const mirrored = { tag_name: release.tag_name, prerelease: false,
      body: `<!-- piik-source: ${latestRevision} -->`, assets: [mirrorAsset] };
    const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input) === DEFAULT_RELEASE_API_URL
      ? new Response(null, { status: 503 }) : Response.json([mirrored]));
    await expect(checkReleaseUpdate({ version: "v1.1.0", revision: currentRevision },
      { fetchImpl, packageTarget })).resolves.toMatchObject({ url: mirrorAsset.browser_download_url,
        releaseURL: `https://atomgit.com/TNTcraftHIM/Piik/releases` });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const assets of [[], [mirrorAsset, mirrorAsset], [{ ...mirrorAsset, type: "source" }],
      [{ ...mirrorAsset, browser_download_url: mirrorAsset.browser_download_url.replace("atomgit.com", "evil.example") }],
      [{ ...mirrorAsset, browser_download_url: mirrorAsset.browser_download_url.replace("v1.2.0", "v1.1.0") }],
    ]) expect(parseMirrorReleaseMetadata({ ...mirrored, assets }, packageTarget)?.url)
      .toBe(`https://atomgit.com/TNTcraftHIM/Piik/releases`);
  });

  it("checks a release without sending installed identity or credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe(DEFAULT_RELEASE_API_URL);
      expect(init?.credentials).toBe("omit");
      expect(JSON.stringify(init)).not.toContain(currentRevision);
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      return new Response(JSON.stringify(release), { status: 200 });
    });
    await expect(checkReleaseUpdate({ version: "v1.1.0", revision: currentRevision }, { fetchImpl }))
      .resolves.toEqual({ version: "v1.2.0", revision: latestRevision,
        url: release.html_url, releaseURL: release.html_url, kind: "update-available" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["v1.1.0", currentRevision, latestRevision, "update-available"],
    ["v1.1.0", latestRevision, latestRevision, "update-available"],
    ["v1.2.0-rc.1", currentRevision, latestRevision, "update-available"],
    ["v1.2.0", currentRevision, latestRevision, "different-build"],
    ["v1.2.0", latestRevision, latestRevision, null],
    ["v1.2.0", currentRevision, null, null],
    ["v1.10.0", currentRevision, latestRevision, null],
    ["development", currentRevision, latestRevision, "official-release"],
    ["development", latestRevision, latestRevision, null],
    ["development", currentRevision, null, null],
  ])("compares %s by release precedence, using SHA only to identify builds", (version, revision, remoteRevision, expected) => {
    expect(releaseUpdateNotice({ version, revision }, {
      version: "v1.2.0", revision: remoteRevision, url: release.html_url, releaseURL: release.html_url,
    })?.kind ?? null).toBe(expected);
  });

  it.each([
    ["v1.9.1", "major-update"],
    ["v0.9.0", "major-update"],
    ["v2.0.0-rc.1", "update-available"],
    ["v2.0.0", "different-build"],
    ["v3.0.0", null],
    ["development", "official-release"],
  ])("warns for a newer major without inferring compatibility from an unknown build: %s", (version, kind) => {
    const latest = parseReleaseMetadata({ ...release, tag_name: "v2.0.0",
      html_url: "https://github.com/TNTcraftHIM/Piik/releases/tag/v2.0.0" })!;
    expect(releaseUpdateNotice({ version, revision: currentRevision }, latest)?.kind ?? null).toBe(kind);
  });

  it("does not offer 2.x to a 3.0 beta, but offers the final 3.0 release", () => {
    for (const [version, expected] of [["v2.6.0", null], ["v3.0.0", "update-available"]] as const) {
      expect(releaseUpdateNotice({ version: "v3.0.0-beta.3", revision: currentRevision }, {
        version, revision: latestRevision, url: release.html_url, releaseURL: release.html_url,
      })?.kind ?? null).toBe(expected);
    }
  });

  it("does not turn branch names, prereleases or malformed metadata into release identity", async () => {
    expect(parseReleaseMetadata({ ...release, target_commitish: "main" })?.revision).toBeNull();
    for (const changed of [
      { tag_name: "short" },
      { tag_name: "v1.2.0-rc.1" },
      { tag_name: "v1.2.0+other" },
      { html_url: "https://evil.example" },
      { html_url: "https://user@github.com/TNTcraftHIM/Piik/releases/tag/v1.2.0" },
      { draft: true },
      { prerelease: true },
    ]) expect(parseReleaseMetadata({ ...release, ...changed })).toBeNull();
    await expect(checkReleaseUpdate({ version: "development", revision: "development" })).resolves.toBeNull();
    await expect(checkReleaseUpdate({ version: "v1.1.0", revision: currentRevision }, {
      fetchImpl: vi.fn<typeof fetch>(async () => new Response("offline", { status: 503 })),
    })).resolves.toBeNull();
  });

  it("uses source provenance and stable precedence when GitHub is unavailable", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input) === DEFAULT_RELEASE_API_URL) return new Response("offline", { status: 503 });
      expect(String(input)).toBe(`${MIRROR_RELEASE_API_URL}?per_page=100&page=1&direction=desc`);
      expect(init?.headers).toEqual({ Accept: "application/json" });
      expect(init?.credentials).toBe("omit");
      return Response.json(mirrorReleases);
    });
    const current = { version: "v1.9.0", revision: currentRevision };
    await expect(checkReleaseUpdate(current, { fetchImpl })).resolves.toEqual({
      kind: "update-available", version: "v1.10.0", revision: latestRevision,
      url: "https://atomgit.com/TNTcraftHIM/Piik/releases",
      releaseURL: "https://atomgit.com/TNTcraftHIM/Piik/releases",
      body: mirrorReleases[1].body,
    });
    await expect(checkReleaseUpdate({ ...current, version: "v2.0.0" }, { fetchImpl })).resolves.toBeNull();
  });

  it("releases an unfinished error response while using the mirror", async () => {
    let errorBodyClosed = false;
    const server = createServer((request, response) => {
      if (request.url === "/primary") {
        response.writeHead(503);
        response.write("busy");
        response.once("close", () => { errorBodyClosed = true; });
        return;
      }
      response.end(JSON.stringify(mirrorReleases));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await expect(checkReleaseUpdate({ version: "v1.0.0", revision: currentRevision }, {
        apiURL: `${origin}/primary`, mirrorAPIURL: `${origin}/mirror`,
      })).resolves.toMatchObject({ version: "v1.10.0", revision: latestRevision });
      await vi.waitFor(() => expect(errorBodyClosed).toBe(true));
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });

  it("gives the mirror its own deadline after a primary timeout", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input) === DEFAULT_RELEASE_API_URL) {
        return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))));
      }
      expect(init?.signal?.aborted).toBe(false);
      return Response.json(mirrorReleases);
    });
    await expect(checkReleaseUpdate({ version: "v1.0.0", revision: currentRevision }, { fetchImpl, timeoutMs: 10 }))
      .resolves.toMatchObject({ version: "v1.10.0" });
  });

  it("cancels a superseded check without starting its mirror", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>((_, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const result = checkReleaseUpdate({ version: "v1.0.0", revision: currentRevision }, {
      fetchImpl, signal: controller.signal,
    });
    controller.abort();
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await expect(result).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("skips an automatic release check when the browser cannot compose cancellation", async () => {
    vi.stubGlobal("AbortSignal", class extends AbortSignal { static override any = undefined!; });
    const fetchImpl = vi.fn<typeof fetch>();
    try {
      await expect(checkReleaseUpdate({ version: "v1.0.0", revision: currentRevision }, {
        fetchImpl, signal: new AbortController().signal,
      })).resolves.toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("finishes mirror pagination and rejects an incomplete list", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === DEFAULT_RELEASE_API_URL) throw new Error("offline");
      return Response.json(new URL(String(input)).searchParams.get("page") === "1"
        ? Array.from({ length: 100 }, () => mirrorReleases[0]) : [mirrorReleases[1]]);
    });
    const current = { version: "v1.9.0", revision: currentRevision };
    await expect(checkReleaseUpdate(current, { fetchImpl })).resolves.toMatchObject({ version: "v1.10.0" });
    fetchImpl.mockImplementation(async (input) => String(input) === DEFAULT_RELEASE_API_URL
      ? new Response(null, { status: 503 }) : Response.json(Array.from({ length: 100 }, () => mirrorReleases[1])));
    await expect(checkReleaseUpdate(current, { fetchImpl })).resolves.toBeNull();
  });

  it("does not query a mirror after a usable primary result, or accept ambiguous provenance", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(release));
    await expect(checkReleaseUpdate({ version: "v1.2.0", revision: latestRevision }, { fetchImpl })).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(parseMirrorReleaseMetadata({ ...mirrorReleases[0], body: mirrorReleases[0].body.repeat(2) })).toBeNull();
    expect(parseMirrorReleaseMetadata({ ...mirrorReleases[0], prerelease: undefined })).toBeNull();
    expect(parseMirrorReleaseMetadata({ ...mirrorReleases[0], tag_name: "v1.0.0-beta.1" })).toBeNull();
  });
});
