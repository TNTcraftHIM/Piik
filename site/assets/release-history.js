import major from 'semver/functions/major';
import rcompare from 'semver/functions/rcompare';
import { DEFAULT_RELEASE_API_URL, parseReleaseMetadata, readReleaseMetadata } from '../../src/client/lib/release-update.ts';

async function read(url) {
  const response = await fetch(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
    signal: AbortSignal.timeout(5000), headers: { Accept: 'application/vnd.github+json' },
  });
  return { data: await readReleaseMetadata(response), more: response.headers.get('Link')?.includes('rel="next"') };
}

function showLatest(metadata) {
  const release = parseReleaseMetadata(metadata);
  if (!release?.publishedAt) return;
  const label = document.getElementById('download-release');
  label.querySelector('b').textContent = release.version;
  const date = label.querySelector('time');
  date.dateTime = release.publishedAt;
  date.textContent = release.publishedAt.slice(0, 10);
  label.hidden = false;
  if (!release.headline) return;
  const heading = document.getElementById('download-headline');
  heading.replaceChildren(...localized(release.headline.en, release.headline['zh-CN']));
  heading.hidden = false;
}

// Publication order can interleave maintenance releases from older major versions.
function stableReleases(entries) {
  const releases = new Map();
  for (const entry of entries) {
    const release = parseReleaseMetadata(entry);
    if (release?.publishedAt) releases.set(release.version, release);
  }
  return [...releases.values()].sort((a, b) => rcompare(a.version, b.version));
}

function introduction(body = '', language) {
  // Squash merges can wrap one paragraph across several lines.
  const section = body.match(new RegExp(`^### ${language}[ \\t]*\\r?\\n`, 'm'));
  const paragraph = section
    ? body.slice(section.index + section[0].length).trimStart().split(/\r?\n(?=\s*$|[-#])/m, 1)[0]
    // Older notes use bilingual lists without standard section headings.
    : body.split(/\r?\n/).find(item => item.startsWith('- ') && /\p{Script=Han}/u.test(item) === (language === '中文'));
  if (!paragraph || paragraph.startsWith('#')) return;
  return paragraph.replace(/^- /, '').replaceAll('**', '').replace(/\r?\n/g, language === '中文' ? '' : ' ');
}

function localized(en, zh) {
  return [['en', en], ['zh-CN', zh]].map(([lang, text]) => {
    const span = document.createElement('span');
    span.lang = lang;
    if (typeof text === 'string') {
      span.textContent = text;
    } else {
      const title = document.createElement('strong');
      title.textContent = text.title;
      span.append(title);
      if (text.description) {
        const description = document.createElement('span');
        description.textContent = text.description;
        span.append(description);
      }
    }
    return span;
  });
}

function renderHistory(releases) {
  const content = document.createDocumentFragment();
  let previous;
  let feature;
  for (const { version, publishedAt, releaseURL, body, headline } of releases) {
    const series = major(version);
    if (previous !== series) {
      const heading = document.createElement('h3');
      heading.textContent = `Piik ${series}.x`;
      if (previous !== undefined) {
        heading.append(...localized(`For channels on ${series}.x`, `适用于 ${series}.x 频道`));
      }
      content.append(heading);
      previous = series;
      feature = undefined;
    }
    if (headline && (headline.en.title !== feature?.en.title || headline['zh-CN'].title !== feature?.['zh-CN'].title)) {
      const heading = document.createElement('h4');
      heading.append(...localized(headline.en.title, headline['zh-CN'].title));
      content.append(heading);
      feature = headline;
    }
    const link = document.createElement('a');
    link.href = releaseURL;
    const tag = document.createElement('b');
    tag.textContent = version;
    const date = document.createElement('time');
    date.dateTime = publishedAt;
    date.textContent = publishedAt.slice(0, 10);
    const summary = document.createElement('span');
    summary.append(...localized(
      introduction(body, 'English') ?? 'Release notes',
      introduction(body, '中文') ?? '查看版本说明',
    ));
    const arrow = document.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    link.append(tag, date, summary, arrow);
    content.append(link);
  }
  return content;
}

export function mountReleaseHistory() {
  void read(DEFAULT_RELEASE_API_URL).then(({ data }) => showLatest(data)).catch(() => {});
  const history = document.getElementById('releases');
  const list = document.getElementById('release-list');
  const loading = document.getElementById('release-loading');
  const error = document.getElementById('release-error');
  history.addEventListener('toggle', async () => {
    if (!history.open || !loading.hidden || (list.childElementCount && error.hidden)) return;
    loading.hidden = false;
    error.hidden = true;
    const entries = [];
    try {
      const endpoint = new URL(DEFAULT_RELEASE_API_URL.replace(/\/latest$/, ''));
      endpoint.searchParams.set('per_page', '100');
      for (let page = 1; ; page++) {
        endpoint.searchParams.set('page', String(page));
        const { data, more } = await read(endpoint);
        if (!Array.isArray(data)) throw new Error('Invalid release history');
        entries.push(...data);
        if (!more || !data.length) break;
      }
    } catch {
      error.hidden = false;
    } finally {
      loading.hidden = true;
    }
    const releases = stableReleases(entries);
    if (releases.length) list.replaceChildren(renderHistory(releases));
    else error.hidden = false;
  });
}
