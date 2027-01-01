import { describe, expect, it } from "vitest";
import MarkdownIt from "markdown-it";
import { collapseCjkSoftbreaks } from "../site/docs/cjk-softbreaks.mjs";
import { documentBody, documentLink, pages } from "../site/docs/pages.mjs";
import { githubSlug } from "../scripts/markdown-slug.mjs";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { THEME_STORAGE_KEY } from "../src/client/ui/theme";
import { resolve } from "node:path";
import { sectionAnchors } from "../site/docs/section-anchors.mjs";
import { diagnosisGuide, diagnosisGuideLabel, guideSections, type ChannelHelpTopic } from "../src/client/ui/diagnosis";
import { t } from "../src/client/ui/copy";

describe("reader documentation publication", () => {
  it("aligns every diagnosis topic with site/docs/section-anchors.mjs, real headings in both EN/ZH guides, and bilingual guide labels", () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const headingAnchors = (source: string, anchors: ReadonlyMap<string, string>) => {
      let fence: string | null = null;
      const counts = new Map<string, number>();
      const resolved = new Set<string>();
      for (const line of readFileSync(resolve(repoRoot, source), "utf8").split(/\r?\n/u)) {
        const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1] ?? null;
        if (fence) {
          if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
          continue;
        }
        if (marker) { fence = marker; continue; }
        const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line)?.[2];
        if (!heading) continue;
        const base = githubSlug(heading);
        if (!base) continue;
        const count = counts.get(base) ?? 0;
        counts.set(base, count + 1);
        const slug = count === 0 ? base : `${base}-${count}`;
        const id = anchors.get(slug);
        if (id) resolved.add(id);
      }
      return resolved;
    };
    const cache = new Map<string, Set<string>>();
    for (const [topic, [page, anchor]] of Object.entries(guideSections) as [ChannelHelpTopic, readonly [string, string]][]) {
      const entries = sectionAnchors[`${page}.md` as keyof typeof sectionAnchors];
      expect(entries, `${topic}: page ${page}.md`).toBeDefined();
      if (anchor) {
        expect(entries.some(([id]) => id === anchor), `${topic}: ${page}.md#${anchor}`).toBe(true);
        for (const docPath of [`${page}.md`, `zh/${page}.md`]) {
          const docPage = pages.find(candidate => candidate.path === docPath);
          expect(docPage, `${topic}: published page ${docPath}`).toBeDefined();
          let resolved = cache.get(docPath);
          if (!resolved) {
            resolved = headingAnchors(docPage!.source, docPage!.anchors);
            cache.set(docPath, resolved);
          }
          expect(resolved.has(anchor), `${topic}: missing real heading for #${anchor} in ${docPage!.source}`).toBe(true);
        }
      }
      const labelKey = diagnosisGuideLabel(topic);
      expect(t("zh", labelKey).trim(), `zh ${topic}`).not.toBe("");
      expect(t("en", labelKey).trim(), `en ${topic}`).not.toBe("");
      for (const lang of ["zh", "zh-Hant", "en", "ja", "ko"]) {
        const prefix = lang === "zh" || lang === "zh-Hant" ? "zh/" : "";
        expect(diagnosisGuide(topic, lang)).toBe(`https://piik.tv/docs/${prefix}${page}.html${anchor && `#${anchor}`}`);
      }
    }
  });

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

  it.each([
    ["docs/guide/privacy.md", "privacy.md", "About"],
    ["docs/guide/privacy.zh-CN.md", "zh/privacy.md", "关于"],
  ])("publishes %s with connection and update endpoints", (source, path, group) => {
    expect(pages.find(page => page.path === path)).toMatchObject({ source, group });
    const markdown = readFileSync(new URL("../" + source, import.meta.url), "utf8");
    const body = documentBody(markdown, source);
    expect(body).not.toMatch(/English.*简体中文/);
    for (const endpoint of [
      "stun:stun.cloudflare.com:3478",
      "stun:stun.l.google.com:19302",
      "stun:stun.nextcloud.com:443",
      "https://api.github.com/repos/TNTcraftHIM/Piik/releases/latest",
      "https://api.atomgit.com/api/v5/repos/TNTcraftHIM/Piik/releases",
    ]) {
      expect(body).toContain(endpoint);
    }
  });

  it("links the privacy statement from the website footer", () => {
    const homepage = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
    const footer = homepage.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/)?.[0];
    expect(footer).toContain('data-doc-page="privacy.html"');
  });

  it("lets the website theme button take its name from the visible target caption", () => {
    const main = readFileSync(new URL("../site/main.js", import.meta.url), "utf8");
    const build = readFileSync(new URL("../scripts/build-website.mjs", import.meta.url), "utf8");
    expect(build).toContain('locale.copy[`theme.${target}.short`]');
    expect(main).not.toMatch(/theme\.setAttribute\(['"]aria-label['"]/);
    expect(build).not.toContain('locale.copy[`theme.${target}`]');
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

  it("collapses wrapped CJK soft breaks while preserving spaces beside Latin text and middle dots", () => {
    const md = new MarkdownIt({ html: true });
    collapseCjkSoftbreaks(md);

    expect(md.render("打开**更多选项**。\n已连接的 App 会响应。\n")).toBe(
      "<p>打开<strong>更多选项</strong>。已连接的 App 会响应。</p>\n",
    );
    expect(md.render("安装适合本机的\n显卡驱动，并在\n[反馈报告](#report)中说明。\n")).toBe(
      '<p>安装适合本机的显卡驱动，并在<a href="#report">反馈报告</a>中说明。</p>\n',
    );
    expect(md.render("使用“这个名称”\n或汉字时保持紧邻。\n")).toBe(
      "<p>使用“这个名称”或汉字时保持紧邻。</p>\n",
    );
    expect(md.render("安卓 Chrome 或\niPhone Safari ·\n[游戏黑屏](#black)\n")).toBe(
      '<p>安卓 Chrome 或\niPhone Safari ·\n<a href="#black">游戏黑屏</a></p>\n',
    );
    expect(md.render("Keep spaces around “Watch”\nwhen wrapping English lines.\n")).toBe(
      "<p>Keep spaces around “Watch”\nwhen wrapping English lines.</p>\n",
    );
    expect(md.render("第一行  \n第二行\n")).toBe(
      "<p>第一行<br>\n第二行</p>\n",
    );
    expect(md.render("한국어 문장을\n이어 씁니다.")).toBe("<p>한국어 문장을\n이어 씁니다.</p>\n");
    expect(md.render("中文。\n· 游戏黑屏")).toBe("<p>中文。\n· 游戏黑屏</p>\n");
    expect(md.render("画面を\n共有します。")).toBe("<p>画面を共有します。</p>\n");
    expect(md.render("输入\n`Piik`\n后确认。")).toBe("<p>输入\n<code>Piik</code>\n后确认。</p>\n");
  });
});
