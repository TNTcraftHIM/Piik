import { anySignal } from "../lib/abort-signal";
import type { AppPage } from "./app-link";
import type { NativePageMediaChoice, NativePageIndexedCandidate, NativePageMpdCandidate, NativePageMpdCatalog } from "../native/wire";
import { inspectIndexedTrack, type IndexedTrackInspection } from "./watch-indexed-source";
import { windowWatchReads } from "./watch-resource";
import { HTMLVideoMedia, type WatchMedia } from "./watch-media";
import { watchOffers } from "./watch-plan";
import { sharableWatchURL, type WatchByteSource, type WatchFormat, type WatchTimeline } from "./protocol";
import { debugEvent } from "../lib/debug";

export interface WatchIndexedChoice { candidate: NativePageIndexedCandidate; inspection?: IndexedTrackInspection; error?: string }
export interface WatchMpdChoice { candidate: NativePageMpdCandidate; catalog?: NativePageMpdCatalog }
export interface WatchMediaSources { currentChoiceId?: string | null; currentURL?: string | null; choices: readonly NativePageMediaChoice[]; indexed: readonly WatchIndexedChoice[]; mpd: readonly WatchMpdChoice[]; error?: string; retryIndexed?: () => Promise<void> }

export function directForwardMediaURL(choice: NativePageMediaChoice): string | undefined {
  if ((choice.format === "file" || choice.format === "hls") && sharableWatchURL(choice.displayURL)) return choice.displayURL;
}

export interface ObserveWatchSourcesOptions {
  /** Skip speculative indexed-track range reads while an automatic direct/HLS/DASH offer exists. */
  deferIndexed?: boolean;
}

const indexedCandidateKey = (candidate: NativePageIndexedCandidate) => `${candidate.totalSize}:${candidate.mimeType}`;

/** One page observation owns its resource cache, the manifest opened for its tracks, reads and listener retirement. */
export function observeWatchSources(
  page: AppPage,
  lifetime: AbortSignal,
  publish: (sources: WatchMediaSources) => void,
  candidateId?: string,
  options?: ObserveWatchSourcesOptions,
): { ready: Promise<WatchMediaSources>; refresh(options?: { includeIndexed?: boolean }): Promise<WatchMediaSources>; ensureIndexed(): Promise<WatchMediaSources>;
  inspectMpd(choiceId: string, cancel: AbortSignal): Promise<void>; unsubscribe(): void } {
  const controller = new AbortController(), signal = anySignal([lifetime, controller.signal]);
  let running: Promise<WatchMediaSources> | null = null, dirty = false;
  let deferIndexed = options?.deferIndexed === true, deferredIndexed = false;
  let wake: AbortController | null = null;
  const inflight = new Map<string, { key: string; controller: AbortController; promise: Promise<WatchIndexedChoice> }>();
  const completed = new Map<string, { key: string; choice: WatchIndexedChoice }>();
  let current: WatchMediaSources = { choices: [], indexed: [], mpd: [] };
  // The App also keeps one catalog for this page.
  let opened: { choiceId: string; catalog: NativePageMpdCatalog } | undefined;
  const mpdChoices = (candidates: readonly NativePageMpdCandidate[]): WatchMpdChoice[] =>
    candidates.map(candidate => ({ candidate, ...(opened?.choiceId === candidate.id && { catalog: opened.catalog }) }));
  const read = windowWatchReads<number>(async (id, offset, length, signal) => {
    const result = await page.readMediaMetadata(id, offset, length, signal, candidateId);
    return { ...result, eof: offset + result.bytes.length === result.totalSize };
  }, "player");
  const abortAllInflight = () => {
    for (const entry of inflight.values()) entry.controller.abort();
    inflight.clear();
  };
  const inspectCandidate = (candidate: NativePageIndexedCandidate): Promise<WatchIndexedChoice> => {
    const key = indexedCandidateKey(candidate);
    const cached = completed.get(candidate.id);
    if (cached && cached.key === key) return Promise.resolve({ ...cached.choice, candidate });
    const existing = inflight.get(candidate.id);
    if (existing && existing.key === key) return existing.promise.then(choice => ({ ...choice, candidate }));
    existing?.controller.abort();
    const entryController = new AbortController();
    const entrySignal = anySignal([signal, entryController.signal]);
    const promise = inspectIndexedTrack(candidate, read, entrySignal).then(
      inspection => ({ candidate, inspection }),
      error => {
        if (entrySignal.aborted) throw error;
        return { candidate, error: error instanceof Error ? error.message : "watch_indexed_unsupported" };
      },
    ).then(choice => {
      if (inflight.get(candidate.id)?.controller === entryController) {
        inflight.delete(candidate.id);
        completed.set(candidate.id, { key, choice });
      }
      return choice;
    }, error => {
      if (inflight.get(candidate.id)?.controller === entryController) inflight.delete(candidate.id);
      throw error;
    });
    // Pruned or superseded entries may reject after refresh moves on; prevent unhandled rejections.
    promise.catch(() => {});
    inflight.set(candidate.id, { key, controller: entryController, promise });
    return promise;
  };
  const waitWithWake = <T>(work: Promise<T>, wakeSignal: AbortSignal): Promise<T | "dirty"> => {
    if (wakeSignal.aborted) return Promise.resolve("dirty");
    return new Promise<T | "dirty">((resolve, reject) => {
      const onWake = () => resolve("dirty");
      wakeSignal.addEventListener("abort", onWake, { once: true });
      work.then(
        value => { wakeSignal.removeEventListener("abort", onWake); resolve(value); },
        error => { wakeSignal.removeEventListener("abort", onWake); reject(error); },
      );
    });
  };
  const refresh = (): Promise<WatchMediaSources> => {
    if (running) return running;
    running = (async () => {
      do {
        dirty = false;
        try {
          signal.throwIfAborted();
          const { currentChoiceId, currentURL, choices, indexedCandidates, mpdCandidates } = await page.mediaSources(candidateId, signal);
          signal.throwIfAborted();
          if (dirty) continue;
          const skipIndexed = deferIndexed && watchOffers({ currentChoiceId, currentURL, choices, mpd: mpdChoices(mpdCandidates) }).length > 0;
          deferredIndexed = skipIndexed && indexedCandidates.length > 0;
          let indexed: WatchIndexedChoice[];
          if (skipIndexed) {
            abortAllInflight();
            indexed = [];
          } else {
            const activeKeys = new Map(indexedCandidates.map(candidate => [candidate.id, indexedCandidateKey(candidate)]));
            for (const [id, entry] of inflight) {
              if (activeKeys.get(id) !== entry.key) {
                entry.controller.abort();
                inflight.delete(id);
              }
            }
            for (const [id, entry] of completed) {
              if (activeKeys.get(id) !== entry.key) completed.delete(id);
            }
            wake = new AbortController();
            const settled = await waitWithWake(Promise.all(indexedCandidates.map(inspectCandidate)), wake.signal);
            wake = null;
            signal.throwIfAborted();
            if (settled === "dirty" || dirty) continue;
            indexed = settled;
          }
          if (!mpdCandidates.some(candidate => candidate.id === opened?.choiceId)) opened = undefined;
          current = { currentChoiceId, currentURL, choices, indexed, mpd: mpdChoices(mpdCandidates), retryIndexed: indexed.some(choice => choice.error) ? retryIndexed : undefined };
        } catch (error) {
          signal.throwIfAborted();
          if (dirty) continue;
          current = { ...current, error: error instanceof Error ? error.message : "watch_source_unavailable" };
        } finally { wake = null; }
        publish(current);
      } while (dirty && !signal.aborted);
      return current;
    })().finally(() => {
      running = null;
      if (dirty && !signal.aborted) void refresh().catch(() => {});
    });
    return running;
  };
  const retryIndexed = async () => {
    if (signal.aborted || !current.retryIndexed) return;
    deferIndexed = false;
    for (const choice of current.indexed) if (choice.error) completed.delete(choice.candidate.id);
    current = { ...current, indexed: current.indexed.filter(choice => !choice.error), retryIndexed: undefined };
    dirty = true;
    wake?.abort();
    await refresh().catch(() => {});
  };
  const ensureIndexed = async (): Promise<WatchMediaSources> => {
    deferIndexed = false;
    if (signal.aborted || !deferredIndexed) return running ?? current;
    dirty = true;
    wake?.abort();
    return refresh();
  };
  const showCatalog = (value: typeof opened) => {
    opened = value;
    current = { ...current, mpd: mpdChoices(current.mpd.map(choice => choice.candidate)) };
    publish(current);
  };
  let stops = 0;
  const inspectMpd = async (choiceId: string, cancel: AbortSignal): Promise<void> => {
    const requireListed = () => { if (!current.mpd.some(choice => choice.candidate.id === choiceId)) throw new Error("watch_page_unavailable"); };
    const reading = anySignal([signal, cancel]);
    reading.throwIfAborted();
    requireListed();
    const started = stops;
    const catalog = await page.inspectMpd(choiceId, reading, candidateId);
    reading.throwIfAborted();
    requireListed();
    if (started !== stops && !catalog.retainedOnStop) throw new Error("watch_source_changed");
    showCatalog({ choiceId, catalog });
  };
  const unlisten = page.listenMediaSources(event => {
    if (event) {
      if (event === "stopped") {
        if (candidateId) return;
        stops++;
        if (opened && !opened.catalog.retainedOnStop) showCatalog(undefined);
      } else if (opened?.catalog.sourceId === event.staleCatalog) showCatalog(undefined);
      return;
    }
    dirty = true;
    wake?.abort();
    void refresh().catch(() => {}); // Only retirement rejects; source failures publish above.
  });
  const unlistenPage = page.listen(event => { if (event === "closed") unsubscribe(); });
  const unsubscribe = () => {
    controller.abort();
    abortAllInflight();
    wake?.abort();
    unlisten(); unlistenPage();
    lifetime.removeEventListener("abort", unsubscribe);
  };
  lifetime.addEventListener("abort", unsubscribe, { once: true });
  if (lifetime.aborted) unsubscribe();
  const reset = (resetOptions?: { includeIndexed?: boolean }) => {
    if (resetOptions?.includeIndexed) deferIndexed = false;
    abortAllInflight();
    completed.clear();
    deferredIndexed = false;
    opened = undefined;
    current = { choices: [], indexed: [], mpd: [] };
    publish(current);
    dirty = true;
    wake?.abort();
    return refresh();
  };
  return { ready: refresh(), refresh: reset, ensureIndexed, inspectMpd, unsubscribe };
}

/** Prepare the main player without transferring the selected page's lifetime. */
async function prepareMainPlayback(page: AppPage, media: WatchMedia, signal: AbortSignal, candidateId?: string): Promise<void> {
  const target = candidateId ?? page.selectedCandidateId;
  await media.ready(signal);
  const main = await media.read();
  const state = main.live ? undefined : await page.read(target);
  signal.throwIfAborted();
  const forwarded = media.retainedByteSource;
  debugEvent("channel", "watch-offer-lengths", { player: state?.duration ?? null, prepared: main.duration,
    format: forwarded?.format ?? null, forwarded: !!forwarded });
  await media.patch({ ...(state && { position: state.position, rate: state.rate }), paused: true });
  signal.throwIfAborted();
  // The main player starts after room confirmation; avoid overlapping original-page sound.
  if (!candidateId) await page.patch({ paused: true }, target);
  signal.throwIfAborted();
}

export async function preparePortableWatchMedia(page: AppPage, url: string, signal: AbortSignal,
  format?: WatchFormat, candidateId?: string): Promise<HTMLVideoMedia> {
  const media = new HTMLVideoMedia(url, format);
  try {
    await prepareMainPlayback(page, media, signal, candidateId);
    return media;
  } catch (error) { media.close(); throw error; }
}

export async function preparePageSuppliedWatchMedia(page: AppPage, byteSource: WatchByteSource,
  signal: AbortSignal, candidateId?: string): Promise<PageSuppliedMedia> {
  signal.throwIfAborted();
  let media: PageSuppliedMedia | undefined;
  try {
    media = new PageSuppliedMedia(page, byteSource);
    await prepareMainPlayback(page, media, signal, candidateId);
    return media;
  } catch (error) {
    media?.close();
    await page.stopMedia(candidateId).catch(() => {});
    throw error;
  }
}

/** Each main player retains access to its page until its owner closes the player. */
export class PageSuppliedMedia extends HTMLVideoMedia {
  private readonly unlistenPage: () => void;
  private readonly releasePage: () => void;
  get retainedByteSource() { return this.byteSource; }
  updateProvider(source: WatchByteSource): void { this.byteSource = source; }
  constructor(readonly page: AppPage, private byteSource: WatchByteSource, timeline?: WatchTimeline) {
    const { resourceId, format } = byteSource;
    super({ resourceId, deadline: "player",
      read: (id, offset, length, signal) => page.readMediaResource(resourceId, id, offset, length, signal) }, format, timeline);
    try { this.releasePage = page.hold(); }
    catch (error) { super.close(); throw error; }
    // Original play/pause/seek events are deliberately not room playback events.
    this.unlistenPage = page.listen(event => { if (event === "closed") this.close(); });
  }
  override close(): void {
    this.unlistenPage();
    super.close();
    this.releasePage();
  }
}
