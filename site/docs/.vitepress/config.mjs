import { defineConfig } from 'vitepress';
import { pages, documentLink, documentImage, repository } from '../pages.mjs';
import { githubSlug } from '../../../scripts/markdown-slug.mjs';
import { THEME_STORAGE_KEY } from '../../../src/client/ui/theme.ts';

const editPattern = ({ frontmatter }) => `https://github.com/TNTcraftHIM/Piik/edit/main/${frontmatter.source}`;
const base = process.env.PIIK_DOCS_BASE || '/docs/';

const sidebar = chinese => {
  const groups = new Map();
  for (const page of pages.filter(page => page.path.startsWith('zh/') === chinese)) {
    if (!groups.has(page.group)) groups.set(page.group, []);
    groups.get(page.group).push({ text: page.text, link: `/${page.path.replace(/\.md$/, '.html')}` });
  }
  groups.get(chinese ? '自部署' : 'Self-hosting').push({
    text: chinese ? '完整配置参考（英文）' : 'Configuration reference',
    link: `${repository}/blob/main/docs/standards/configuration.md`,
  });
  return Array.from(groups, ([text, items]) => ({ text, items, collapsed: true }));
};

export default defineConfig({
  base,
  srcDir: '../../build/docs-source',
  outDir: '../../build/site/docs',
  cacheDir: '../../build/docs-cache',
  tempDir: '../../build/docs-temp',
  title: 'Piik',
  head: [
    ['link', { rel: 'icon', href: `${base}../favicon.ico` }],
    ['link', { rel: 'icon', type: 'image/png', sizes: '96x96', href: `${base}../assets/favicon.png` }],
    ['link', { rel: 'icon', type: 'image/svg+xml', sizes: 'any', href: `${base}../assets/favicon.svg` }],
  ],
  description: 'Piik guides, troubleshooting and self-hosting.',
  cleanUrls: false,
  appearance: { storageKey: THEME_STORAGE_KEY },
  transformHead({ head }) {
    // VitePress 1's startup script ignores appearance.storageKey. Keep its
    // first paint on the same preference as the native runtime and homepage.
    const appearance = head.find(([tag, attrs]) => tag === 'script' && attrs.id === 'check-dark-mode');
    if (appearance) appearance[2] = `;(() => {
      let preference;
      try { preference = localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}); } catch {}
      const dark = preference === 'dark' || (preference !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.toggle('dark', dark);
    })()`;
  },
  lastUpdated: false,
  vite: { publicDir: false },
  locales: {
    root: { label: 'English', lang: 'en', themeConfig: { sidebar: sidebar(false) } },
    zh: {
      label: '简体中文', lang: 'zh-CN', description: 'Piik 使用教程、问题排查与自部署指南。',
      themeConfig: {
        sidebar: sidebar(true),
        nav: [{ text: 'Piik 官网', link: 'https://piik.tv/?lang=zh-CN' }, { text: '打开在线版', link: 'https://demo.piik.tv' }],
        outline: { level: [2, 3], label: '本页内容' },
        docFooter: { prev: '上一页', next: '下一页' },
        editLink: { pattern: editPattern, text: '在 GitHub 上改进此页' },
        sidebarMenuLabel: '文档目录', returnToTopLabel: '回到顶部', darkModeSwitchLabel: '外观',
        lightModeSwitchTitle: '切换浅色', darkModeSwitchTitle: '切换深色', langMenuLabel: '切换语言',
        skipToContentLabel: '跳到正文',
      },
    },
  },
  themeConfig: {
    siteTitle: false,
    nav: [{ text: 'Piik website', link: 'https://piik.tv/?lang=en' }, { text: 'Open Piik online', link: 'https://demo.piik.tv' }],
    socialLinks: [{ icon: 'github', link: repository }],
    outline: [2, 3],
    editLink: {
      pattern: editPattern,
      text: 'Improve this page on GitHub',
    },
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: 'Search Piik Documentation', buttonAriaLabel: 'Search Piik Documentation' },
          modal: { displayDetails: 'Show result excerpts', resetButtonTitle: 'Clear search terms', backButtonTitle: 'Close search' },
        },
        miniSearch: {
          options: {
            tokenize: text => Array.from(new Intl.Segmenter('zh', { granularity: 'word' }).segment(text.replace(/’/g, "'")))
              .filter(part => part.isWordLike).map(part => part.segment),
          },
        },
        locales: {
          zh: { translations: {
            button: { buttonText: '搜索 Piik 文档中心', buttonAriaLabel: '搜索 Piik 文档中心' },
            modal: {
              displayDetails: '显示结果摘要', resetButtonTitle: '清除搜索词', backButtonTitle: '关闭搜索',
              noResultsText: '没有找到相关帮助：',
              footer: { selectText: '打开', navigateText: '选择结果', closeText: '关闭',
                selectKeyAriaLabel: '回车键', navigateUpKeyAriaLabel: '向上方向键',
                navigateDownKeyAriaLabel: '向下方向键', closeKeyAriaLabel: 'Esc 键' },
            },
          } },
        },
      },
    },
  },
  markdown: {
    anchor: { slugify: githubSlug },
    headers: { slugify: githubSlug },
    toc: { slugify: githubSlug },
    config(md) {
      md.core.ruler.after('inline', 'piik-document-links', state => {
        const page = pages.find(page => page.path === state.env.relativePath);
        if (!page) return;
        for (const token of state.tokens.flatMap(token => token.children ?? [])) {
          if (token.type === 'link_open') token.attrSet('href', documentLink(token.attrGet('href'), page.source));
          if (token.type === 'image') token.attrSet('src', documentImage(token.attrGet('src'), page.source));
        }
      });
      // VitePress supplies the old IDs first. Keep them as static deep-link targets and
      // publish the shared IDs through its heading links, outline, and local search.
      md.core.ruler.after('anchor', 'piik-section-anchors', state => {
        const page = pages.find(page => page.path === state.env.relativePath);
        if (!page) return;
        for (const [index, heading] of state.tokens.entries()) {
          if (heading.type !== 'heading_open') continue;
          const legacy = heading.attrGet('id');
          const id = page.anchors.get(legacy);
          if (!id) throw new Error('Missing public section anchor in ' + page.source + ': ' + legacy);
          if (id === legacy) continue;
          heading.attrSet('id', id);
          const children = state.tokens[index + 1].children;
          const permalink = children.find(token => token.type === 'link_open' && token.attrGet('class') === 'header-anchor');
          permalink.attrSet('href', '#' + id);
          const alias = new state.Token('html_inline', '', 0);
          alias.content = `<span id="${md.utils.escapeHtml(legacy)}" aria-hidden="true"></span>`;
          children.unshift(alias);
        }
      });
    },
  },
  transformPageData(data) {
    const page = pages.find(page => page.path === data.relativePath);
    if (page) data.frontmatter.source = page.source;
  },
});
