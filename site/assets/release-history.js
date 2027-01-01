import major from 'semver/functions/major';
import rcompare from 'semver/functions/rcompare';
import {
  DEFAULT_RELEASE_API_URL, MIRROR_RELEASE_API_URL,
  parseMirrorReleaseMetadata, parseReleaseMetadata, readReleaseMetadata,
} from '../../src/client/lib/release-update.ts';

async function read(url, { fetchImpl = globalThis.fetch, mirror = false, timeoutMs = 5000 } = {}) {
  const response = await fetchImpl(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: mirror ? 'application/json' : 'application/vnd.github+json' },
  });
  return { data: await readReleaseMetadata(response), next: response.headers.get('Link')?.match(/<([^>]+)>;\s*rel="next"/i)?.[1] };
}

function showLatest(release) {
  if (!release) return;
  const label = document.getElementById('download-release');
  label.querySelector('b').textContent = release.version;
  const date = label.querySelector('time');
  if (release.publishedAt) {
    date.dateTime = release.publishedAt;
    date.textContent = release.publishedAt.slice(0, 10);
    date.hidden = false;
  } else {
    date.removeAttribute('datetime');
    date.textContent = '';
    date.hidden = true;
  }
  label.hidden = false;
  if (!release.headline) return;
  const heading = document.getElementById('download-headline');
  heading.href = release.releaseURL;
  heading.replaceChildren(...localized(release.headline.en, release.headline['zh-CN']));
  heading.hidden = false;
}

// Publication order can interleave maintenance releases from older major versions.
function stableReleases(entries, parse = parseReleaseMetadata) {
  const releases = new Map();
  for (const entry of entries) {
    const release = parse(entry);
    if (release) releases.set(release.version, release);
  }
  return [...releases.values()].sort((a, b) => rcompare(a.version, b.version));
}

async function readHistory(options, mirror) {
  const endpoint = new URL(mirror ? options.mirrorAPIURL ?? MIRROR_RELEASE_API_URL
    : (options.apiURL ?? DEFAULT_RELEASE_API_URL).replace(/\/latest$/, ''));
  endpoint.searchParams.set('per_page', '100');
  if (mirror) endpoint.searchParams.set('direction', 'desc');
  const entries = [], tags = new Set(), links = new Set();
  for (let page = 1; ; page++) {
    endpoint.searchParams.set('page', String(page));
    const { data, next } = await read(endpoint, { ...options, mirror });
    if (!Array.isArray(data) || data.length > 100) throw new Error('Invalid release history');
    // Only the mirror probes one page beyond an exact multiple of 100.
    if (mirror && !data.length) break;
    // Count every tag, including prereleases. An advertised next page must make progress.
    const before = tags.size;
    for (const entry of data) if (typeof entry?.tag_name === 'string') tags.add(entry.tag_name);
    if (tags.size === before || !mirror && links.has(next)) {
      throw new Error(mirror ? 'Incomplete mirror release history' : 'Incomplete release history');
    }
    entries.push(...data.filter(entry => entry?.draft === undefined || entry.draft === false));
    if (mirror ? data.length < 100 : !next) break;
    if (!mirror) links.add(next);
  }
  return stableReleases(entries, mirror ? parseMirrorReleaseMetadata : parseReleaseMetadata);
}

export async function fetchLatestRelease(options = {}) {
  try {
    const { data } = await read(options.apiURL ?? DEFAULT_RELEASE_API_URL, options);
    const release = parseReleaseMetadata(data);
    if (release) return release;
  } catch {
    // Fall back to AtomGit when GitHub is blocked, slow or malformed.
  }
  const releases = await readHistory(options, true);
  return releases[0] ?? null;
}

export async function fetchReleaseHistory(options = {}) {
  try {
    const releases = await readHistory(options, false);
    if (releases.length) return releases;
  } catch {
    // Fall back to AtomGit when GitHub is unavailable.
  }
  const releases = await readHistory(options, true);
  if (!releases.length) throw new Error('No releases available');
  return releases;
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
    const summary = document.createElement('span');
    summary.append(...localized(
      introduction(body, 'English') ?? 'Release notes',
      introduction(body, '中文') ?? '查看版本说明',
    ));
    const arrow = document.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    if (publishedAt) {
      const date = document.createElement('time');
      date.dateTime = publishedAt;
      date.textContent = publishedAt.slice(0, 10);
      link.append(tag, date, summary, arrow);
    } else {
      link.append(tag, summary, arrow);
    }
    content.append(link);
  }
  return content;
}

export function mountReleaseHistory(options = {}) {
  void fetchLatestRelease(options).then(showLatest).catch(() => {});
  const history = document.getElementById('releases');
  const list = document.getElementById('release-list');
  const loading = document.getElementById('release-loading');
  const error = document.getElementById('release-error');
  history.addEventListener('toggle', async () => {
    if (!history.open || !loading.hidden || (list.childElementCount && error.hidden)) return;
    loading.hidden = false;
    error.hidden = true;
    try {
      const releases = await fetchReleaseHistory(options);
      list.replaceChildren(renderHistory(releases));
    } catch {
      error.hidden = false;
    } finally {
      loading.hidden = true;
    }
  });
}
