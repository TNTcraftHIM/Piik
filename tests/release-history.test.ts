import { describe, expect, it, vi } from "vitest";
import { DOMImplementation } from "@xmldom/xmldom";
import { fetchLatestRelease, fetchReleaseHistory, mountReleaseHistory } from "../site/assets/release-history.js";
import { DEFAULT_RELEASE_API_URL, MIRROR_RELEASE_API_URL } from "../src/client/lib/release-update";

const revision = "b".repeat(40);
// The reviewed feature opening is shared by the two releases. Each has its own summary.
const opening = [
  "**Keep the same channel address**",
  "With Piik Tunnel, friends can use the same address after you restart your channel. You can also use a temporary address or your own domain.",
  "**重开频道，地址不变**",
  "使用 Piik 隧道，重启频道后朋友仍能用原地址回来。你也可以继续用临时地址或自己的域名。",
].join("\n\n");
const body = [opening, "### English",
  "Piik 3.2.0 adds fixed addresses, inline chat images and easier playback recovery. If you host a channel, back it up before updating. The upgraded channel database cannot be opened in 3.0 or 3.1.",
  "### 中文",
  "Piik 3.2.0 新增固定频道地址、聊天图片预览和一起看进度恢复。自己托管频道的用户请先备份再升级。升级后的频道数据库无法用 3.0 或 3.1 打开。",
].join("\n\n");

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
      headline: { en: { title: "Keep the same channel address" }, "zh-CN": { title: "重开频道，地址不变" } },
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
      headline: { en: { title: "Keep the same channel address" }, "zh-CN": { title: "重开频道，地址不变" } },
      publishedAt: "2026-12-18T10:00:00.000Z",
      releaseURL: "https://atomgit.com/TNTcraftHIM/Piik/releases",
    });
    const history = await fetchReleaseHistory({ fetchImpl });
    expect(history.map(item => item.version)).toEqual(["v3.2.0", "v3.1.0"]);
    expect(history[0].releaseURL).toBe("https://atomgit.com/TNTcraftHIM/Piik/releases");
  });

  it.each(["repeated next", "repeated page", "empty next"])("discards partial GitHub history on %s", async fault => {
    let pages = 0;
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (String(input).startsWith(MIRROR_RELEASE_API_URL)) return Response.json(mirrorReleases);
      if (++pages > 2) throw new Error("unexpected extra page");
      const tag = pages === 1 || fault === "repeated page" ? "v3.2.0" : "v3.1.0";
      const data = pages === 2 && fault === "empty next" ? [] : [
        { ...githubRelease, tag_name: tag, html_url: githubRelease.html_url.replace("v3.2.0", tag) },
      ];
      const next = fault === "repeated next" ? 2 : pages + 1;
      return Response.json(data, { headers: { Link: '<https://api.github.com/releases?page=' + next + '>; rel="next"' } });
    });
    const rows = await fetchReleaseHistory({ fetchImpl });
    expect(pages).toBe(2);
    expect(rows.map(row => row.version)).toEqual(["v3.2.0", "v3.1.0"]);
    expect(rows.every(row => row.releaseURL.startsWith("https://atomgit.com/"))).toBe(true);
  });

  it("reads long GitHub histories past pages containing only prereleases", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      const tag = "v3.0." + page;
      return Response.json([{ ...githubRelease, tag_name: tag, prerelease: page === 2,
        html_url: githubRelease.html_url.replace("v3.2.0", tag) }], {
        headers: page < 12 ? { Link: '<https://api.github.com/releases?page=' + (page + 1) + '>; rel="next"' } : {},
      });
    });
    const rows = await fetchReleaseHistory({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(12);
    expect(rows).toHaveLength(11);
    expect(rows[0].version).toBe("v3.0.12");
    expect(rows.at(-1)?.version).toBe("v3.0.1");
  });

  it("excludes mirror drafts from latest and history while allowing absent and false draft flags", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => String(input).startsWith(MIRROR_RELEASE_API_URL)
      ? Response.json([{ ...mirrorReleases[1], tag_name: "v3.9.0", draft: true },
        { ...mirrorReleases[1], draft: false }, mirrorReleases[0]])
      : new Response(null, { status: 503 }));
    expect((await fetchLatestRelease({ fetchImpl }))?.version).toBe("v3.2.0");
    expect((await fetchReleaseHistory({ fetchImpl })).map(row => row.version)).toEqual(["v3.2.0", "v3.1.0"]);
  });

  it("accepts a full tenth mirror page and checks for later releases", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (!String(input).startsWith(MIRROR_RELEASE_API_URL)) throw new TypeError("offline");
      const page = Number(new URL(String(input)).searchParams.get("page"));
      if (page > 10) return Response.json([]);
      return Response.json(Array.from({ length: 100 }, (_, i) => ({ ...mirrorReleases[0],
        tag_name: "v3.0." + ((page - 1) * 100 + i) })));
    });
    const rows = await fetchReleaseHistory({ fetchImpl });
    expect(rows).toHaveLength(1000);
    expect(rows[0].version).toBe("v3.0.999");
    expect(fetchImpl).toHaveBeenCalledTimes(12);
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

it.each(["GitHub", "AtomGit"])("renders one bilingual headline and distinct change summaries from %s", async provider => {
  const maintenance = [opening, "### English",
    "This update fixes a stall that could prevent people from joining or creating rooms. It reduces crackling in shared audio and buffering when friends join some on-demand videos. Check your public address settings before upgrading if you use Cloudflare.",
    "### 中文",
    "修复了加入或创建房间时整个频道可能卡住的问题。同时分享麦克风和设备声音时，爆音更少了。朋友中途加入时，部分点播视频的缓冲也减少了。使用 Cloudflare 的用户请在升级前留意公网地址设置。",
  ].join("\n\n");
  const release = (version: string, notes: string) => ({ ...githubRelease, tag_name: version,
    html_url: githubRelease.html_url.replace("v3.2.0", version), body: notes });
  const latest = release("v3.2.1", maintenance);
  const history = [githubRelease, latest, release("v3.1.0", "### English\n\n#### Details\n\n### 中文\n\n#### 详情")];
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    if (String(input).startsWith(MIRROR_RELEASE_API_URL)) return Response.json(history.map(item => ({
      ...item, body: item.body + "\n\n<!-- piik-source: " + revision + " -->\n",
    })));
    if (provider === "AtomGit") throw new TypeError("offline");
    return Response.json(String(input) === DEFAULT_RELEASE_API_URL ? latest : history);
  });

  const doc = new DOMImplementation().createDocument(null, "main");
  const element = (name: string) => {
    const node = doc.createElement(name);
    const append = (...children: Node[]) => children.forEach(child => node.appendChild(child));
    return Object.assign(node, { append, replaceChildren: append, hidden: true });
  };
  const headline = element("a"), list = element("div");
  const toggle = vi.fn();
  const nodes = {
    "download-headline": headline, "download-release": { querySelector: element },
    releases: { open: true, addEventListener: toggle }, "release-list": list,
    "release-loading": element("span"), "release-error": element("span"),
  };
  vi.stubGlobal("document", { createElement: element, createDocumentFragment: () => element("fragment"),
    getElementById: (id: keyof typeof nodes) => nodes[id] });
  try {
    mountReleaseHistory({ fetchImpl });
    await vi.waitFor(() => expect(headline.hidden).toBe(false));
    if (provider === "AtomGit") {
      fetchImpl.mockRejectedValueOnce(new TypeError("offline")).mockRejectedValueOnce(new TypeError("offline"));
      await toggle.mock.calls[0][1]();
      expect(nodes["release-error"].hidden).toBe(false);
      expect(list.childNodes).toHaveLength(0);
    }
    await toggle.mock.calls[0][1]();
    expect(Array.from(headline.childNodes, node => (node as HTMLElement).lang)).toEqual(["en", "zh-CN"]);
    expect(headline.textContent).toContain("With Piik Tunnel, friends");
    expect(headline.textContent).toContain("使用 Piik 隧道，重启频道");
    const headings = list.getElementsByTagName("h4");
    expect(headings).toHaveLength(1);
    expect(headings[0].textContent).toBe("Keep the same channel address重开频道，地址不变");
    const rows = Array.from(list.getElementsByTagName("a"), node => node.textContent);
    expect(rows[0]).toMatch(/v3\.2\.1.*This update fixes a stall.*修复了加入或创建房间/);
    expect(rows[1]).toMatch(/v3\.2\.0.*Piik 3\.2\.0 adds fixed addresses.*Piik 3\.2\.0 新增固定频道地址/);
    expect(rows[2]).toMatch(/v3\.1\.0.*Release notes查看版本说明/);
    if (provider === "GitHub") expect(fetchImpl).toHaveBeenCalledTimes(2);
    const fetched = fetchImpl.mock.calls.length;
    Object.defineProperty(list, "childElementCount", { value: list.childNodes.length });
    await toggle.mock.calls[0][1]();
    expect(fetchImpl).toHaveBeenCalledTimes(fetched);
  } finally { vi.unstubAllGlobals(); }
});
