import { describe, expect, it, vi } from "vitest";
import { fetchLatestRelease, fetchReleaseHistory } from "../site/assets/release-history.js";
import { DEFAULT_RELEASE_API_URL, MIRROR_RELEASE_API_URL } from "../src/client/lib/release-update";

const revision = "b".repeat(40);
const body = [
  "**Watch together, right in the room.**",
  "Paste a video link to watch in sync.",
  "",
  "**房间里，一起看视频。**",
  "粘贴网页视频链接就能同步观看。",
  "",
  "### English",
  "Adds Watch Together and fixed tunnel links.",
  "",
  "### 中文",
  "新增一起看网页视频与固定隧道地址。",
].join("\n");

const githubRelease = {
  tag_name: "v3.2.0",
  target_commitish: revision,
  html_url: "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.2.0",
  published_at: "2026-12-18T10:00:00Z",
  draft: false,
  prerelease: false,
  body,
};

const mirrorReleases = [
  {
    tag_name: "v3.1.0",
    prerelease: false,
    created_at: "2026-12-10T08:00:00Z",
    body: `### English\nMaintenance update.\n\n### 中文\n维护更新。\n\n<!-- piik-source: ${revision} -->\n`,
  },
  {
    tag_name: "v3.2.0",
    prerelease: false,
    created_at: "2026-12-18T10:00:00Z",
    body: `${body}\n\n<!-- piik-source: ${revision} -->\n`,
  },
  {
    tag_name: "v3.3.0",
    prerelease: true,
    created_at: "2026-12-19T00:00:00Z",
    body: `Incomplete mirror.\n\n<!-- piik-source: ${revision} -->\n`,
  },
];

describe("Website release metadata fallback", () => {
  it("uses GitHub directly without contacting AtomGit when GitHub succeeds", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(githubRelease));
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toMatchObject({
      version: "v3.2.0",
      publishedAt: "2026-12-18T10:00:00.000Z",
      releaseURL: githubRelease.html_url,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toBe(DEFAULT_RELEASE_API_URL);
  });

  it("falls back to AtomGit with semantic ordering and provenance when GitHub fails", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input).startsWith("https://api.github.com/")) {
        throw new TypeError("network blocked");
      }
      expect(String(input)).toBe(`${MIRROR_RELEASE_API_URL}?per_page=100&direction=desc&page=1`);
      return Response.json(mirrorReleases);
    });
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toMatchObject({
      version: "v3.2.0",
      publishedAt: "2026-12-18T10:00:00.000Z",
      releaseURL: "https://atomgit.com/TNTcraftHIM/Piik/releases",
    });
    const history = await fetchReleaseHistory({ fetchImpl });
    expect(history.map(item => item.version)).toEqual(["v3.2.0", "v3.1.0"]);
    expect(history[0].releaseURL).toBe("https://atomgit.com/TNTcraftHIM/Piik/releases");
  });

  it("rejects an incomplete mirror list when both primary and fallback fail to finish", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input).startsWith("https://api.github.com/")) {
        return new Response(null, { status: 503 });
      }
      return Response.json(Array.from({ length: 100 }, () => mirrorReleases[1]));
    });
    await expect(fetchReleaseHistory({ fetchImpl })).rejects.toThrow("Incomplete mirror release history");
  });
});
