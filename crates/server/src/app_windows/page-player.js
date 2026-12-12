// This bridge observes and controls media only. Website data never carries App authority.
(() => {
  const installed = Symbol.for('piik-page-player');
  if (document[installed]) return;
  Object.defineProperty(document, installed, { value: true });
  const uuid = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  };
  const frame = uuid(), elements = new Map(), byVideo = new WeakMap();
  const children = new Map();
  const encoder = new TextEncoder();
  const forward = message => {
    if (window !== top) { parent.postMessage(message, '*'); return; }
    const envelope = { ...message, document: frame };
    const post = value => window.chrome.webview.postMessage(JSON.stringify(value));
    if (message.kind !== 'resources' && message.kind !== 'candidates') { post(envelope); return; }
    const fields = message.kind === 'resources' ? ['urls'] : ['removed', 'candidates'];
    const batch = { ...envelope };
    for (const field of fields) batch[field] = [];
    // Include frame ancestry and both halves of a candidate update in the Native IPC byte budget.
    const base = encoder.encode(JSON.stringify(batch)).length;
    let bytes = base;
    const flush = () => {
      post(batch);
      for (const field of fields) batch[field] = [];
      bytes = base;
    };
    for (const field of fields) {
      for (const item of message[field]) {
        const length = encoder.encode(JSON.stringify(item)).length;
        if (base + length > 65536) continue;
        if (bytes + length + Number(batch[field].length > 0) > 65536) flush();
        bytes += length + Number(batch[field].length > 0);
        batch[field].push(item);
      }
    }
    if (bytes > base) flush();
  };
  const send = payload => forward({ bridge: 'piik-page-player', frame, ancestors: [], ...payload });
  addEventListener('message', event => {
    if (event.source === window || event.data?.bridge !== 'piik-page-player') return;
    const element = [...document.querySelectorAll('iframe')].find(iframe => iframe.contentWindow === event.source);
    if (!element) return;
    const ancestors = event.data.ancestors;
    if (!Array.isArray(ancestors)) return;
    const childFrame = ancestors[0] || event.data.frame, previous = children.get(event.source);
    if (previous && previous.frame !== childFrame) send({ kind: 'removed', removed: previous.frame });
    children.set(event.source, { element, frame: childFrame });
    forward({ ...event.data, ancestors: [frame, ...ancestors] });
  });
  if (window === top) send({ kind: 'document' });
  const resources = new PerformanceObserver(list => {
    let urls = [];
    for (const entry of list.getEntries()) {
      if (entry.name.length > 4096 || !/^https?:\/\//.test(entry.name)) continue;
      urls.push(entry.name);
      if (urls.length === 128) { send({ kind: 'resources', urls }); urls = []; }
    }
    if (urls.length) send({ kind: 'resources', urls });
  });
  resources.observe({ type: 'resource', buffered: true });
  const state = video => ({ position: video.currentTime, paused: video.paused, rate: video.playbackRate,
    volume: video.volume, muted: video.muted,
    duration: Number.isFinite(video.duration) ? video.duration : null, readyState: video.readyState, ended: video.ended,
    buffered: Array.from({ length: video.buffered.length }, (_, index) => [video.buffered.start(index), video.buffered.end(index)]) });
  let timer;
  const identity = video => {
    if (video.srcObject) return video.srcObject;
    if (video.currentSrc) return video.currentSrc;
    // A fresh element can declare its source before the browser selects it.
    const src = video.getAttribute('src');
    if (src !== null) return src.trim() ? video.src : null;
    const sources = video.querySelectorAll(':scope > source');
    return sources.length === 1 && sources[0].getAttribute('src')?.trim() ? sources[0].src : null;
  };
  const resource = entry => {
    const value = identity(entry.video) ?? '';
    if (value !== entry.identity) {
      // The first source binds an empty selection. Later replacements retire resource-bound commands.
      if (entry.identity) entry.revision++;
      entry.identity = value;
      // Native correlates ordinary URLs with responses. Keep objects and oversized URLs local.
      entry.resource = typeof value === 'string' && value.length <= 4096 && encoder.encode(value).length <= 4096 ? value : uuid();
    }
    return entry.resource;
  };
  const report = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      // Resolve replacements against the whole candidate batch, including separate DOM mutations.
      const previous = [...elements.keys()];
      discoverVideos();
      const removed = previous.filter(id => !elements.has(id));
      send({ kind: 'candidates', removed, candidates: [...elements].map(([media, entry]) => {
        const { video } = entry;
        const source = sourceReport(entry);
        const title = video.getAttribute('aria-label') || video.title || document.title || location.hostname;
        return { media, ...source, title: title.match(/^.{0,256}/su)[0].toWellFormed(),
          duration: Number.isFinite(video.duration) ? video.duration : null };
      }) });
    }, 80);
  };
  const sourceReport = entry => {
    const observed = resource(entry);
    let url = null;
    if (observed && observed === entry.video.currentSrc) {
      try { const source = new URL(observed); if (['http:', 'https:'].includes(source.protocol) && !source.username && !source.password) url = source.href; } catch {}
    }
    return { resource: observed, revision: entry.revision, url };
  };
  const discoverVideos = () => {
    const videos = document.querySelectorAll('video');
    const removed = [...elements].filter(([, entry]) => !entry.video.isConnected);
    if (removed.length) {
      const replacements = new Map(), oldSources = new Set(), ambiguous = new Set();
      for (const video of videos) {
        const source = identity(video);
        replacements.set(source, replacements.has(source) ? null : video);
      }
      for (const [, entry] of removed) {
        if (oldSources.has(entry.identity)) ambiguous.add(entry.identity);
        oldSources.add(entry.identity);
      }
      for (const [, entry] of removed) {
        // A page can rebuild several players together. Only one-to-one source matches inherit commands.
        const replacement = replacements.get(entry.identity);
        if (entry.identity && !ambiguous.has(entry.identity) && replacement && !byVideo.has(replacement)) {
          byVideo.delete(entry.video);
          byVideo.set(replacement, entry);
        }
      }
    }
    for (const [id, entry] of removed) { entry.lifetime.abort(); elements.delete(id); }
    for (const video of videos) {
      const entry = byVideo.get(video) || { media: uuid(), revision: 0 };
      const { media } = entry;
      if (elements.has(media)) continue;
      const lifetime = new AbortController();
      entry.video = video;
      entry.lifetime = lifetime;
      byVideo.set(video, entry); elements.set(media, entry);
      for (const event of ['emptied', 'loadstart']) video.addEventListener(event, report, { signal: lifetime.signal });
      for (const event of ['emptied', 'loadedmetadata', 'loadeddata', 'play', 'playing', 'pause', 'seeked', 'ratechange', 'volumechange', 'ended', 'waiting', 'error']) {
        video.addEventListener(event, () => {
          if (!video.isConnected) return;
          send({ kind: 'sample', media, ...sourceReport(entry), event });
          if (event === 'loadedmetadata' || event === 'loadeddata') report();
        }, { signal: lifetime.signal });
      }
    }
  };
  const discover = () => {
    for (const [source, child] of children) if (!child.element.isConnected) { children.delete(source); send({ kind: 'removed', removed: child.frame }); }
    report();
  };
  new MutationObserver(discover).observe(document, { childList: true, subtree: true, attributeFilter: ['title', 'aria-label'] });
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', discover, { once: true });
  else discover();
  addEventListener('pagehide', () => {
    clearTimeout(timer);
    timer = undefined;
    send({ kind: 'removed', removed: frame });
  });
  addEventListener('message', event => {
    const command = event.data;
    if (command?.bridge !== 'piik-page-command') return;
    for (const iframe of document.querySelectorAll('iframe')) iframe.contentWindow?.postMessage(command, '*');
    if (command.frame !== frame) return;
    const entry = elements.get(command.media), video = entry?.video;
    if (video?.isConnected) resource(entry);
    if (!video?.isConnected || !command.originalPage && entry.revision !== command.revision) {
      send({ kind: 'reply', request: command.request, error: 'page_candidate_unavailable' });
      return;
    }
    try {
      if (video.error) {
        send({ kind: 'reply', request: command.request, error: 'watch_media_failed' });
        return;
      }
      if (command.kind === 'patch') {
        const value = command.patch;
        if (value.volume !== undefined) video.volume = value.volume;
        if (value.muted !== undefined) video.muted = value.muted;
        if (value.position !== undefined) video.currentTime = value.position;
        if (value.rate !== undefined) video.playbackRate = value.rate;
        if (value.paused !== undefined) {
          entry.playRequest = command.request;
          const playRevision = entry.revision;
          if (value.paused) video.pause();
          else void video.play().catch(error => {
            if (!video.isConnected || entry.video !== video || entry.playRequest !== command.request || error?.name === 'AbortError') return;
            const source = sourceReport(entry);
            if (entry.revision !== playRevision) return;
            if (error?.name === 'NotAllowedError') send({ kind: 'blocked', media: command.media });
            else send({ kind: 'sample', media: command.media, ...source, event: 'error' });
          });
        }
      }
      send({ kind: 'reply', request: command.request, state: state(video) });
    } catch (error) {
      const blocked = error?.name === 'NotAllowedError';
      if (blocked) send({ kind: 'blocked', media: command.media });
      send({ kind: 'reply', request: command.request, error: blocked ? 'watch_autoplay_blocked' : 'watch_media_failed' });
    }
  });
})();
