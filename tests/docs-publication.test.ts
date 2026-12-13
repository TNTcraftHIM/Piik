import { describe, expect, it } from "vitest";
import { documentBody, documentLink, pages } from "../site/docs/pages.mjs";
import {
  RELEASES_API,
  SITE_ORIGIN,
  pageHtmlUrl,
  pageMarkdownUrl,
  renderLlmsBundle,
  renderLlmsIndex,
  renderMarkdownDocument,
  renderRobots,
  renderSitemap,
  writeAgentSiteFiles,
} from "../site/docs/agent-docs.mjs";
import { githubSlug } from "../scripts/markdown-slug.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { THEME_STORAGE_KEY } from "../src/client/ui/theme";

describe("reader documentation publication", () => {
  it("omits the repository language row while keeping ordinary linked instructions", () => {
    const title = "# Join a room\n\n";
    const navigation = "English · [简体中文](./joining.zh-CN.md)";
    const start = "Open your [invitation](./invite.md).\n";
    expect(documentBody(title + navigation + " · [Back to Piik](../../README.md)\n\n" + start, "docs/guide/joining.md"))
      .toBe(title + start);
    const linkedNote = title + navigation + " is available in the reader menu.\n\n" + start;
    expect(documentBody(linkedNote, "docs/guide/joining.md")).toBe(linkedNote);
  });

  it("publishes both help homepages with three starting tasks and header-owned language navigation", () => {
    const homepages = pages.filter(page => page.path === "index.md" || page.path === "zh/index.md");
    expect(homepages.map(page => page.path).sort()).toEqual(["index.md", "zh/index.md"]);
    for (const page of homepages) {
      const source = readFileSync(new URL("../" + page.source, import.meta.url), "utf8");
      const body = documentBody(source, page.source);
      expect(body).toContain("# " + page.text + "\n\n");
      expect(page.anchors.get(githubSlug(page.text))).toBe("piik-documentation");
      expect(body).not.toMatch(/English.*简体中文/);
      const tasks = body.match(/<section class="help-actions">([\s\S]*?)<\/section>/)?.[1];
      expect(tasks?.match(/^- /gm)).toHaveLength(3);
    }
  });

  it("uses the shared appearance key before the native documentation runtime starts", () => {
    const config = readFileSync(new URL("../site/docs/.vitepress/config.mjs", import.meta.url), "utf8");
    const template = config.match(/appearance\[2\] = (`[\s\S]*?`);/)?.[1];
    expect(template).toBeTruthy();
    const script = runInNewContext(template!, { THEME_STORAGE_KEY });
    for (const [preference, systemDark, blocked, expected] of [
      ["light", true, false, false], ["dark", false, false, true],
      [null, true, false, true], ["auto", false, false, false],
      [null, true, true, true],
    ] as const) {
      let dark = false;
      runInNewContext(script, {
        document: { documentElement: { classList: { toggle: (_name: string, value: boolean) => { dark = value; } } } },
        localStorage: { getItem: (key: string) => {
          if (blocked) throw new Error("Storage disabled");
          expect(key).toBe("piik:ui-theme");
          return preference;
        } },
        window: { matchMedia: () => ({ matches: systemDark }) },
      });
      expect(dark).toBe(expected);
    }
  });
  it("preserves repository anchors for apostrophes, numbered steps and Chinese punctuation", () => {
    expect(githubSlug("Join a friend's room")).toBe("join-a-friends-room");
    expect(githubSlug("2. Enable HTTPS")).toBe("2-enable-https");
    expect(githubSlug("可选：启用媒体兜底")).toBe("可选启用媒体兜底");
    expect(githubSlug("Piik &amp; **friends**")).toBe("piik-friends");
    expect(githubSlug("The App reports `unsupported_storage_version`"))
      .toBe("the-app-reports-unsupported_storage_version");
  });

  it("maps bilingual storage troubleshooting links to one public section ID", () => {
    const publicLink = "./troubleshooting.html#unsupported-storage-version";
    expect(documentLink("./troubleshooting.md#the-app-reports-unsupported_storage_version",
      "docs/guide/getting-started.md")).toBe(publicLink);
    expect(documentLink("./troubleshooting.zh-CN.md#app-提示-unsupported_storage_version",
      "docs/guide/getting-started.zh-CN.md")).toBe(publicLink);
  });

  it("resolves website guide fragments after query parameters", () => {
    const homepage = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
    const links = [...homepage.matchAll(/href="([^"]*docs\/[^"]*#[^"]+)"/g)].map(([, href]) => new URL(href, "https://piik.tv"));
    expect(links.some(url => url.search && url.hash)).toBe(true);
    for (const url of links) {
      const fragment = url.hash.slice(1);
      const path = url.pathname.slice("/docs/".length).replace(/\.html$/, ".md");
      expect(pages.find(page => page.path === path)?.anchors.get(fragment), url.href).toBe(fragment);
    }
  });

  it("keeps translated guides and anchors local, while linking unpublished references to their source", () => {
    const guide = "docs/guide/getting-started.zh-CN.md";
    expect(documentLink("../../cmd/piik-app/README.zh-CN.md#诊断", guide)).toBe("./app.html#diagnostics");
    expect(documentLink("./getting-started.md#share-with-piik-app", guide)).toBe("./../getting-started.html#share-with-piik-app");
    expect(documentLink("/docs/guide/network.zh-CN.md", guide)).toBe("./network.html");
    expect(documentLink("../deployment.md", guide)).toBe("./../deployment.html");
    expect(documentLink("../../crates/server/README.md#run", guide))
      .toBe("https://github.com/TNTcraftHIM/Piik/blob/main/crates/server/README.md#run");
    expect(documentLink("../todo.md", guide)).toBe("https://github.com/TNTcraftHIM/Piik/blob/main/docs/todo.md");
    expect(documentLink("#选择-app-模式", guide)).toBe("#choose-an-app-mode");
    expect(documentLink("./getting-started.zh-CN.md?lang=zh#选择-app-模式", guide)).toBe("./getting-started.html?lang=zh#choose-an-app-mode");
    for (const href of ["?lang=en", "https://demo.piik.tv", "mailto:example@example.com"]) {
      expect(documentLink(href, guide)).toBe(href);
    }
  });

  it("generates llms.txt, language bundles, clean Markdown mirrors, sitemap.xml and robots.txt from pages.mjs", async () => {
    const readSource = (page: (typeof pages)[number]) =>
      readFileSync(new URL("../" + page.source, import.meta.url), "utf8");
    const index = renderLlmsIndex(pages);
    expect(index).toContain("https://piik.tv/llms-full.txt");
    expect(index).toContain("https://piik.tv/llms-zh.txt");
    expect(index).toContain(RELEASES_API);
    expect(index).not.toContain("api.atomgit.com");
    for (const page of pages) {
      expect(index).toContain(pageMarkdownUrl(page));
      expect(index).toContain(pageHtmlUrl(page));
    }

    const enBundle = renderLlmsBundle(pages, readSource, { chinese: false });
    const zhBundle = renderLlmsBundle(pages, readSource, { chinese: true });
    expect(enBundle).toContain("Source: https://piik.tv/docs/troubleshooting.html");
    expect(zhBundle).toContain("来源：https://piik.tv/docs/zh/troubleshooting.html");
    for (const bundle of [enBundle, zhBundle]) {
      expect(bundle).toContain(RELEASES_API);
      expect(bundle).not.toContain("api.atomgit.com");
      expect(bundle).not.toMatch(/\]\(\.\.?\//);
      expect(bundle).not.toContain('<section class="help-actions">');
      expect(bundle).not.toContain("<HelpSearch />");
      expect(bundle).not.toContain("layout: page");
    }

    const samplePage = pages.find((page) => page.path === "zh/getting-started.md")!;
    const rewritten = renderMarkdownDocument(
      "# 入门\n\n[English](./getting-started.md) · 简体中文\n\n查看[排查](./troubleshooting.zh-CN.md#app-提示-unsupported_storage_version)、[`package.json`](../../package.json) 与 `[代码](./keep-me.md)`。\n\n```md\n[示例](./keep-fence.md)\n```\n",
      samplePage,
    );
    expect(rewritten).not.toContain("[English](./getting-started.md)");
    expect(rewritten).toContain("(https://piik.tv/docs/zh/troubleshooting.html#unsupported-storage-version)");
    expect(rewritten).toContain("[`package.json`](https://github.com/TNTcraftHIM/Piik/blob/main/package.json)");
    expect(rewritten).toContain("`[代码](./keep-me.md)`");
    expect(rewritten).toContain("[示例](./keep-fence.md)");

    const sitemap = renderSitemap(pages);
    expect(sitemap).toContain("<loc>https://piik.tv/</loc>");
    expect(sitemap).toContain("<loc>https://piik.tv/docs/</loc>");
    expect(sitemap).toContain("<loc>https://piik.tv/docs/zh/</loc>");
    expect(sitemap).toContain("<loc>https://piik.tv/docs/zh/troubleshooting.html</loc>");

    const robots = renderRobots();
    expect(robots).toContain("Sitemap: https://piik.tv/sitemap.xml");

    const out = mkdtempSync(join(tmpdir(), "piik-agent-docs-"));
    try {
      await writeAgentSiteFiles(out);
      const imageUrls = new Set<string>();
      for (const rel of ["llms-full.txt", "llms-zh.txt", ...pages.map((page) => join("docs", page.path))]) {
        const text = readFileSync(join(out, rel), "utf8");
        for (const [, target] of text.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)) {
          imageUrls.add(target);
        }
      }
      expect(imageUrls.has(`${SITE_ORIGIN}/docs/assets/guide/network-paths.en.svg`)).toBe(true);
      expect(imageUrls.has(`${SITE_ORIGIN}/docs/assets/guide/network-paths.zh-CN.svg`)).toBe(true);
      for (const imageUrl of imageUrls) {
        const parsed = new URL(imageUrl);
        if (parsed.origin !== SITE_ORIGIN) continue;
        expect(existsSync(join(out, parsed.pathname.slice(1))), imageUrl).toBe(true);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
