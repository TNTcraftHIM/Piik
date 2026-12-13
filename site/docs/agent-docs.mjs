// Generate machine-readable website artifacts directly from the published
// documentation manifest (pages.mjs) so humans, search engines, and AI agents
// share one authoritative source with zero duplicate copy to maintain.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { documentBody, documentImage, documentLink, pages, repository } from "./pages.mjs";

export const SITE_ORIGIN = "https://piik.tv";
export const RELEASES_API = "https://api.github.com/repos/TNTcraftHIM/Piik/releases/latest";
export const ATOMGIT_RELEASES = "https://atomgit.com/TNTcraftHIM/Piik/releases";

export function pageHtmlUrl(page) {
  if (page.path === "index.md") return `${SITE_ORIGIN}/docs/`;
  if (page.path === "zh/index.md") return `${SITE_ORIGIN}/docs/zh/`;
  return `${SITE_ORIGIN}/docs/${page.path.replace(/\.md$/, ".html")}`;
}

export function pageMarkdownUrl(page) {
  return `${SITE_ORIGIN}/docs/${page.path}`;
}

function absolutizeTarget(target, baseUrl) {
  if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return target;
  return new URL(target, baseUrl).href;
}

function rewriteMarkdownText(text, page, referencedAssets) {
  const htmlBase = pageHtmlUrl(page);
  // Match standalone inline code spans first so code examples are never
  // rewritten, while still matching Markdown links whose label contains code
  // (e.g. `[`package.json`](../package.json)` or multi-line link labels).
  return text.replace(
    /(`+[^`]*`+)|(!?\[(?:[^\]`]|`[^`]*`)*\])\(([^)\s]+)([^)]*)\)/g,
    (match, codeSpan, label, rawHref, tail) => {
      if (codeSpan) return codeSpan;
      const isImage = label.startsWith("!");
      const rewritten = isImage
        ? documentImage(rawHref, page.source)
        : documentLink(rawHref, page.source);
      const absolute = absolutizeTarget(rewritten, htmlBase);
      if (isImage && referencedAssets) {
        const parsed = new URL(absolute);
        if (parsed.origin === SITE_ORIGIN && parsed.pathname.startsWith("/docs/assets/")) {
          referencedAssets.add(parsed.pathname.slice("/docs/".length));
        }
      }
      return `${label}(${absolute}${tail})`;
    },
  );
}

/**
 * Render one published documentation page into clean, self-contained Markdown
 * suitable for LLM agents and support bots: strips VitePress frontmatter and
 * layout-only wrappers, omits the repository language row, and resolves every
 * relative link and image to its canonical public URL.
 */
export function renderMarkdownDocument(markdown, page, referencedAssets) {
  const body = documentBody(markdown, page.source)
    .replace(/\r\n/g, "\n")
    .replace(/^---\n[\s\S]*?\n---\n*/, "")
    .replace(/^\s*<(?:\/?(?:section|header|div)(?:\s+[^>]*)?|HelpSearch\s*\/?)>\s*$/gm, "")
    .replace(/<br\s*\/?>/g, "");
  const lines = body.split("\n");
  let fence = null;
  const segments = [];
  let prose = [];
  const flushProse = () => {
    if (!prose.length) return;
    segments.push(rewriteMarkdownText(prose.join("\n"), page, referencedAssets));
    prose = [];
  };
  for (const line of lines) {
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line.trimStart());
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) {
        flushProse();
        fence = marker;
        segments.push(line);
      } else if (fence === marker && line.trim() === fence.repeat(line.trim().length)) {
        fence = null;
        segments.push(line);
      } else {
        segments.push(line);
      }
      continue;
    }
    if (fence) segments.push(line);
    else prose.push(line);
  }
  flushProse();
  return segments.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function groupPages(list) {
  const groups = new Map();
  for (const page of list) {
    if (!groups.has(page.group)) groups.set(page.group, []);
    groups.get(page.group).push(page);
  }
  return groups;
}

/** Concise llmstxt.org index pointing agents to core facts and clean Markdown docs. */
export function renderLlmsIndex(pageList = pages) {
  const enPages = pageList.filter((page) => !page.path.startsWith("zh/"));
  const zhPages = pageList.filter((page) => page.path.startsWith("zh/"));
  const lines = [
    "# Piik",
    "",
    "> Your own online living room — free, open-source, self-hosted screen sharing, room voice, chat, watch-together, and remote co-play. Friends join in any browser with a link (no accounts or installs required); Piik App adds native capture, remote control, and local hosting.",
    "> 属于你的线上客厅——免费开源、可自托管的屏幕共享、房间语音、聊天、同步观影与多人同乐。发个链接，朋友用浏览器即可免注册免安装加入；Piik App 提供原生采集、远程控制与本机托管。",
    "",
    "## Key Links",
    "",
    `- [Website](${SITE_ORIGIN}/): Product overview, FAQ, and downloads`,
    "- [Online Demo](https://demo.piik.tv/): Public P2P-first browser entry (no installation required)",
    `- [GitHub Repository](${repository}): Source code (MIT), issues, and releases`,
    `- [GitHub Latest Release API](${RELEASES_API}): Authoritative current version and original package assets`,
    `- [AtomGit Domestic Mirror](${ATOMGIT_RELEASES}): Mirror for downloads in Mainland China`,
    `- [Complete English Documentation (Markdown bundle)](${SITE_ORIGIN}/llms-full.txt): All published English reader guides in one file`,
    `- [完整简体中文文档合集 (Markdown bundle)](${SITE_ORIGIN}/llms-zh.txt): 全部简体中文指南与疑难解答合集，适合客服与问答机器人直接抓取`,
    "",
    "## English Documentation",
    "",
  ];
  for (const [group, items] of groupPages(enPages)) {
    lines.push(`### ${group}`, "");
    for (const page of items) {
      lines.push(`- [${page.text}](${pageMarkdownUrl(page)}) ([HTML](${pageHtmlUrl(page)}))`);
    }
    lines.push("");
  }
  lines.push("## 简体中文文档", "");
  for (const [group, items] of groupPages(zhPages)) {
    lines.push(`### ${group}`, "");
    for (const page of items) {
      lines.push(`- [${page.text}](${pageMarkdownUrl(page)}) ([网页版](${pageHtmlUrl(page)}))`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

/** Concatenated single-file Markdown documentation pack for one language. */
export function renderLlmsBundle(pageList, readSource, { chinese = false } = {}) {
  const selected = pageList.filter((page) => page.path.startsWith("zh/") === chinese);
  const header = chinese
    ? [
        "# Piik 简体中文文档合集",
        "",
        "> 属于你的线上客厅——免费开源、可自托管的屏幕共享、房间语音、聊天、同步观影与多人同乐。",
        `> 官网：${SITE_ORIGIN}/?lang=zh-CN ｜ 在线体验：https://demo.piik.tv/ ｜ 最新下载：${repository}/releases/latest ｜ 国内镜像：${ATOMGIT_RELEASES}`,
        `> 本文件由官网构建流程直接从仓库权威文档自动生成；最新版本号与发布信息请以 ${RELEASES_API} 为准。`,
      ]
    : [
        "# Piik Complete Documentation (English)",
        "",
        "> Your own online living room — free, open-source, self-hosted screen sharing, room voice, chat, watch-together, and remote co-play.",
        `> Website: ${SITE_ORIGIN}/ | Online demo: https://demo.piik.tv/ | Downloads: ${repository}/releases/latest | China mirror: ${ATOMGIT_RELEASES}`,
        `> Generated directly from the repository's published reader guides; check ${RELEASES_API} for the latest release metadata.`,
      ];
  const sections = [header.join("\n")];
  for (const page of selected) {
    const clean = renderMarkdownDocument(readSource(page), page).trim();
    const meta = chinese
      ? `来源：${pageHtmlUrl(page)} ｜ Markdown：${pageMarkdownUrl(page)}`
      : `Source: ${pageHtmlUrl(page)} | Markdown: ${pageMarkdownUrl(page)}`;
    sections.push(`---\n\n<!-- ${page.path} -->\n${meta}\n\n${clean}`);
  }
  return sections.join("\n\n") + "\n";
}

export function renderRobots() {
  return [
    "User-agent: *",
    "Allow: /",
    "",
    `Sitemap: ${SITE_ORIGIN}/sitemap.xml`,
    "",
  ].join("\n");
}

function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderSitemap(pageList = pages) {
  const urls = [
    `${SITE_ORIGIN}/`,
    `${SITE_ORIGIN}/film/`,
    ...pageList.map(pageHtmlUrl),
  ];
  const entries = urls.map((url) => `  <url><loc>${escapeXml(url)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

export async function writeAgentSiteFiles(outputDir, rootDir = fileURLToPath(new URL("../../", import.meta.url))) {
  const outRoot = typeof outputDir === "string" ? outputDir : fileURLToPath(outputDir);
  const sources = new Map();
  const referencedAssets = new Set();
  for (const page of pages) {
    const markdown = await readFile(resolve(rootDir, page.source), "utf8");
    sources.set(page.path, markdown);
    const mdTarget = resolve(outRoot, "docs", page.path);
    await mkdir(dirname(mdTarget), { recursive: true });
    await writeFile(mdTarget, renderMarkdownDocument(markdown, page, referencedAssets));
  }
  const readSource = (page) => sources.get(page.path);
  await Promise.all([
    ...[...referencedAssets].map(async (assetPath) => {
      const target = resolve(outRoot, "docs", assetPath);
      await mkdir(dirname(target), { recursive: true });
      await cp(resolve(rootDir, "docs", assetPath), target);
    }),
    writeFile(resolve(outRoot, "llms.txt"), renderLlmsIndex(pages)),
    writeFile(resolve(outRoot, "llms-full.txt"), renderLlmsBundle(pages, readSource, { chinese: false })),
    writeFile(resolve(outRoot, "llms-zh.txt"), renderLlmsBundle(pages, readSource, { chinese: true })),
    writeFile(resolve(outRoot, "robots.txt"), renderRobots()),
    writeFile(resolve(outRoot, "sitemap.xml"), renderSitemap(pages)),
  ]);
}
