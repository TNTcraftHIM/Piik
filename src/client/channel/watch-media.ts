import { anySignal } from "../lib/abort-signal";
import { playbackOutput } from "../media/playback-output";
import { requireVideoFrameCallbacks } from "../media/video-frame-proof";
import type Hls from "hls.js";
import type { WatchByteSource, WatchTimeline, WatchFormat } from "./protocol";
import { watchResourceUnavailable, hasWatchMediaSource, windowWatchReads, openWatchResource, watchDashMediaSource, watchReaderFailures, WATCH_MEDIA_RESPONSE_MS, type WatchByteReader, type WatchReadDeadline, type WatchResourceLease } from "./watch-resource";
import { watchReadSize } from "./watch-read-windows";
import { createWatchHlsLoader, watchHlsUrl } from "./watch-hls-loader";
import { isWatchMp4, WatchMp4Media } from "./watch-mp4-media";
import { watchElementFailure } from "./watch-media-failure";
import { WatchDashMedia } from "./watch-dash-media";
import { WatchHlsTimeline, type WatchLiveWindow } from "./watch-hls-timeline";

export interface WatchAudioTrack { id: number; name: string; language?: string; channels?: string; selected: boolean }
export type WatchListening = Pick<HTMLMediaElement, "volume" | "muted">;
export function watchVolumeLocked(video: HTMLVideoElement | null | undefined): boolean {
  return !!video && !!globalThis.CSS?.supports("selector(:volume-locked)") && video.matches(":volume-locked");
}
export interface WatchMediaState extends Partial<WatchListening> {
  position: number;
  paused: boolean;
  rate: number;
  duration: number | null;
  readyState: number;
  buffered: [number, number][] | null;
  ended: boolean;
  live?: WatchLiveWindow;
}
export type WatchMediaPatch = Partial<Pick<WatchMediaState, "position" | "paused" | "rate">>;
export type WatchMediaEvent = "emptied" | "loadedmetadata" | "loadeddata" | "play" | "playing" | "pause" | "seeked" | "ratechange" | "volumechange" | "ended" | "waiting" | "error" | "blocked" | "closed" | "audiotracks" | "visibility-resumed" | "source-unavailable";

/** Local player access only. Domain clocks and shared playback belong to WatchPlayer. */
export type WatchPresentation = { kind: "video"; element: HTMLVideoElement; audio?: { muted: boolean } }
  | { kind: "embed"; element: HTMLElement; setVisible(visible: boolean, automaticPlayback?: boolean): void; mounted(): void }
  | { kind: "external" };

export interface WatchMedia {
  readonly page?: AppPagePort | null;
  readonly retainedByteSource?: WatchByteSource;
  setListening?(value: Partial<WatchListening>): Promise<void>;
  audioAvailable?(): boolean | undefined;
  readonly presentation?: WatchPresentation;
  readonly seekTolerance?: number;
  readonly seekEvents?: boolean;
  /** A hint for the first media request only. Metadata still owns the initial seek. */
  setStartPosition?(seconds: number): void;
  playbackAvailable?(): boolean;
  playbackRates?(): readonly number[];
  audioTracks?(): readonly WatchAudioTrack[];
  selectAudioTrack?(id: number): void;
  /** For embedded media, the room stage calls presentation.mounted() after taking the element. */
  waitForPresentation?(signal: AbortSignal): Promise<void>;
  read(): Promise<WatchMediaState>;
  patch(value: WatchMediaPatch): Promise<void>;
  ready(signal: AbortSignal): Promise<void>;
  listen(changed: (event: WatchMediaEvent) => void): () => void;
  close(): void;
}

export function waitForWatchMedia(media: Pick<WatchMedia, "read" | "listen">, signal: AbortSignal, setup?: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    let checking = false, checkAgain = false, finished = false, prepared = !setup, failed = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      unlisten(); signal.removeEventListener("abort", cancel);
      error ? reject(error) : resolve();
    };
    const cancel = () => finish(new DOMException("Cancelled", "AbortError"));
    const check = () => {
      if (!prepared || finished) return;
      if (checking) { checkAgain = true; return; }
      checking = true;
      void media.read().then(state => {
        if (failed) finish(new Error("watch_media_failed"));
        else if (state.readyState >= 2) finish();
      }, error => finish(error))
        .finally(() => {
          checking = false;
          if (checkAgain) { checkAgain = false; check(); }
        });
    };
    const unlisten = media.listen(event => {
      if (event === "closed" || event === "source-unavailable") finish(new Error(event === "closed" ? "watch_media_failed" : "watch_source_unavailable"));
      else {
        if (event === "error" && prepared) failed = true;
        check();
      }
    });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else if (setup) void setup.then(() => { prepared = true; check(); }, error => finish(error));
    else check();
  });
}

interface WatchResourceSource {
  resourceId: string;
  read: WatchByteReader;
  deadline: WatchReadDeadline;
}

export class HTMLVideoMedia implements WatchMedia {
  readonly video = requireVideoFrameCallbacks(document.createElement("video"));
  private pendingOutputPlay = false;
  private readonly detachOutput = playbackOutput.attach(this.video);
  readonly presentation = { kind: "video" as const, element: this.video, audio: this };
  // Keep the user's listening preference while the selected output cannot render.
  private mutedWhileOutputFailed?: boolean;
  get muted(): boolean { return this.mutedWhileOutputFailed ?? this.video.muted; }
  set muted(value: boolean) {
    if (this.mutedWhileOutputFailed === undefined) this.video.muted = value;
    else if (this.mutedWhileOutputFailed !== value) {
      this.mutedWhileOutputFailed = value;
      this.video.dispatchEvent(new Event("volumechange"));
    }
  }
  private readonly syncOutput = () => {
    const failed = playbackOutput.failedFor(this.video);
    if (failed) {
      this.mutedWhileOutputFailed ??= this.video.muted;
      this.video.muted = true;
    } else if (this.mutedWhileOutputFailed !== undefined) {
      this.video.muted = this.mutedWhileOutputFailed;
      this.mutedWhileOutputFailed = undefined;
    }
    if (this.pendingOutputPlay && (failed || !this.detachOutput.getWaiting())) {
      this.pendingOutputPlay = false;
      this.playVideo();
    }
  };
  private readonly releaseOutput = playbackOutput.subscribe(this.syncOutput);
  private readonly nativeVolumeChanged = () => {
    if (this.mutedWhileOutputFailed !== undefined && !this.video.muted) {
      this.mutedWhileOutputFailed = false;
      this.video.muted = true;
    }
  };
  private lifetime = new AbortController();
  private setup: Promise<void>;
  // The same media lease proves initial data once; seeking does not revoke that proof.
  private initialDataReady = false;
  private hls?: Hls;
  private startPosition?: number;
  setStartPosition(seconds: number): void {
    if (this.timeline !== "media" || this.lifetime.signal.aborted || this.initialDataReady || this.hls?.loadingEnabled) return;
    // The manifest can arrive before or after the clock reply. Never restart a loader.
    if (this.hls) this.hls.config.startPosition = seconds;
    else this.startPosition = seconds;
  }
  private hlsTimeline?: WatchHlsTimeline;
  private resource?: WatchResourceLease;
  private mp4?: WatchMp4Media;
  private dash?: WatchDashMedia;
  private failure: Error | null = null;
  private directFile?: "file" | "unknown";
  get needsFinitePreview(): boolean { return this.directFile !== undefined; }
  private seekableRanges(): [number, number][] {
    const { seekable } = this.video;
    return Array.from({ length: seekable.length }, (_, index): [number, number] => [seekable.start(index), seekable.end(index)])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start);
  }
  hasSeekableTimeline(position = this.video.currentTime): boolean {
    const { duration } = this.video;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || position < 0 || position > duration) return false;
    return this.seekableRanges().some(([start, end]) => start <= position && position <= end);
  }
  async resolveDirectPreview(signal: AbortSignal): Promise<boolean> {
    await this.setup;
    signal.throwIfAborted();
    if (!this.needsFinitePreview) return false;
    if (this.directFile === "file") await this.ready(signal);
    return this.directFile === "unknown" || !this.hasSeekableTimeline();
  }
  constructor(url: string | ((signal: AbortSignal) => Promise<WatchResourceLease>) | WatchResourceSource, format?: WatchFormat, private timeline?: WatchTimeline, allowDirectPreview = false) {
    this.video.addEventListener("volumechange", this.nativeVolumeChanged);
    this.syncOutput();
    if (this.detachOutput.getWaiting()) void this.detachOutput.ready.then(() => {
      if (!this.lifetime.signal.aborted) this.syncOutput();
    });
    this.video.playsInline = true;
    this.video.preload = "auto";
    this.setup = this.load(url, format, allowDirectPreview).catch(error => {
      if (this.lifetime.signal.aborted) return;
      this.failure = error instanceof Error ? error : new Error("watch_media_failed"); this.video.dispatchEvent(new Event("error"));
      throw error;
    });
    void this.setup.catch(() => {});
  }
  private async load(source: string | ((signal: AbortSignal) => Promise<WatchResourceLease>) | WatchResourceSource, format: WatchFormat | undefined, allowDirectPreview: boolean): Promise<void> {
    let url: string;
    if (format === "dash") {
      if (typeof source === "function") throw new Error("watch_media_unsupported");
      return this.openDash(source);
    }
    const hlsResource = typeof source === "object" && format === "hls" ? source : undefined;
    let hlsModule = hlsResource ? await probeWatchHls() : undefined;
    this.lifetime.signal.throwIfAborted();
    if (typeof source === "object") {
      const peer = source;
      if (hlsModule) source = watchHlsUrl(peer.resourceId);
      else {
        if (format === "file" && hasWatchMediaSource()) {
          const read = windowWatchReads(async (id, offset, length, signal) => {
            try { return await peer.read(id, offset, length, signal); }
            catch (error) {
              signal.throwIfAborted();
              throw error instanceof Error && watchReaderFailures.has(error.message) ? error : new Error("watch_media_failed");
            }
          }, "player");
          const first = await read(peer.resourceId, 0, watchReadSize(), this.lifetime.signal);
          this.lifetime.signal.throwIfAborted();
          if (isWatchMp4(first)) {
            const mp4 = this.mp4 = new WatchMp4Media(this.video, peer.resourceId, read, first, this.lifetime.signal, error => {
              this.failure = error; this.video.dispatchEvent(new Event("error"));
            });
            try { await mp4.open(); return; }
            catch (error) {
              mp4.close(); this.mp4 = undefined; this.lifetime.signal.throwIfAborted();
              // Only a known MSE capability rejection retains the native URL path.
              if (!(error instanceof Error) || error.message !== "watch_mp4_mse_unavailable") throw error;
            }
          }
        }
        source = signal => openWatchResource(peer.resourceId, peer.read, peer.deadline, signal);
      }
    }
    if (typeof source === "function") {
      const resource = await source(this.lifetime.signal);
      if (this.lifetime.signal.aborted) { resource.close(); return; }
      this.resource = resource; url = resource.url;
    } else url = source;
    const signal = this.lifetime.signal;
    const probe = format === undefined ? await detectWatchFormat(url, signal) : undefined;
    const detected = format ?? probe?.format;
    if (detected === "dash") {
      signal.throwIfAborted();
      return this.openDash(url);
    }
    const hlsProbe = probe?.format === "hls" ? probe : undefined;
    try {
      signal.throwIfAborted();
      if (detected === "unknown" && this.timeline !== "media" && !allowDirectPreview)
        throw new Error("watch_source_inspection_unavailable");
      if (allowDirectPreview && (detected === "file" || detected === "unknown")) this.directFile = detected;
      if (detected === "hls") {
        if (hlsModule === undefined) hlsModule = await probeWatchHls();
        signal.throwIfAborted();
        if (!hlsModule && this.timeline === undefined) await requireNativeHlsVod(url, signal, hlsProbe);
      }
    } finally {
      if (hlsProbe?.reader) await closeWatchReader(hlsProbe.reader);
    }
    signal.throwIfAborted();
    if (hlsModule) {
      const { Hls, watchHlsFailure } = hlsModule;
      const hls = this.hls = new Hls({ backBufferLength: 30, liveDurationInfinity: true, lowLatencyMode: false,
        ...(this.startPosition !== undefined && { startPosition: this.startPosition }),
        ...(hlsResource && { loader: createWatchHlsLoader(hlsResource.read, this.lifetime.signal) }) });
      this.hlsTimeline = new WatchHlsTimeline(hls, this.timeline);
      for (const event of [Hls.Events.AUDIO_TRACKS_UPDATED, Hls.Events.AUDIO_TRACK_SWITCHING, Hls.Events.AUDIO_TRACK_SWITCHED])
        hls.on(event, () => this.video.dispatchEvent(new Event("audiotracks")));
      hls.on(Hls.Events.ERROR, (_event, error) => {
        if (!error.fatal || this.lifetime.signal.aborted) return;
        const failure = watchHlsFailure(error, !!hlsResource);
        this.failure = new Error(failure === "watch_media_failed" ? watchElementFailure(this.video.error) ?? failure : failure); this.video.dispatchEvent(new Event("error"));
      });
      hls.loadSource(url); hls.attachMedia(this.video);
    } else {
      if (this.timeline === "program") throw new Error("watch_live_timeline_unsupported");
      this.video.src = url;
    }
  }
  private async openDash(source: string | WatchResourceSource): Promise<void> {
    if (this.timeline === "program") throw new Error("watch_live_timeline_unsupported");
    const dash = this.dash = new WatchDashMedia(this.video, source, this.lifetime.signal, error => {
      this.failure = error; this.video.dispatchEvent(new Event("error"));
    });
    await dash.open();
  }
  private playbackError(): Error | null {
    if (this.failure) return this.failure;
    const code = watchElementFailure(this.video.error);
    return code ? new Error(code) : null;
  }
  async read(): Promise<WatchMediaState> {
    await this.setup;
    const video = this.video;
    const error = this.playbackError();
    if (error) throw error;
    const program = video.readyState >= 1 ? this.hlsTimeline?.read(video) : null;
    return { position: video.currentTime, paused: video.paused, rate: video.playbackRate,
      duration: program ? null : Number.isFinite(video.duration) ? video.duration : null, readyState: video.readyState,
      buffered: Array.from({ length: video.buffered.length }, (_, i): [number, number] => [video.buffered.start(i), video.buffered.end(i)]), ended: video.ended, ...program };
  }
  async patch(value: WatchMediaPatch): Promise<void> {
    await this.setup;
    this.lifetime.signal.throwIfAborted();
    if (value.position !== undefined)
      this.video.currentTime = this.directFile ? watchSeekPosition(value.position, this.seekableRanges(), value.position - this.video.currentTime)
        : this.hlsTimeline?.localPosition(value.position) ?? value.position;
    if (value.rate !== undefined) this.video.playbackRate = value.rate;
    if (value.paused !== undefined) {
      this.pendingOutputPlay = !value.paused;
      if (value.paused) this.video.pause();
      else this.syncOutput();
    }
  }
  private playVideo(): void {
    void this.video.play().catch(error => {
      if (this.lifetime.signal.aborted || error instanceof DOMException && error.name === "AbortError") return;
      if (error instanceof DOMException && error.name === "NotAllowedError") this.video.dispatchEvent(new Event("blocked"));
      else {
        this.failure = new Error(watchElementFailure(this.video.error) ?? "watch_media_failed");
        this.video.dispatchEvent(new Event("error"));
      }
    });
  }
  async ready(signal: AbortSignal): Promise<void> {
    const lifetime = anySignal([signal, this.lifetime.signal]);
    try {
      lifetime.throwIfAborted();
      if (!this.initialDataReady) {
        await waitForWatchMedia(this, lifetime, this.setup);
        this.initialDataReady = true;
      } else await this.read();
      lifetime.throwIfAborted();
    } catch (error) {
      const reason = lifetime.aborted ? error : this.playbackError() ?? error;
      this.dispose();
      throw reason;
    }
  }
  audioAvailable(): boolean | undefined { return this.dash?.audioAvailable(); }
  listen(changed: (event: WatchMediaEvent) => void): () => void {
    const lifetime = new AbortController();
    for (const event of ["loadedmetadata", "loadeddata", "play", "playing", "pause", "seeked", "ratechange", "ended", "waiting", "error", "blocked", "closed", "audiotracks"] as const)
      this.video.addEventListener(event, () => changed(event), { signal: lifetime.signal });
    return () => lifetime.abort();
  }
  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.dispose();
    this.video.dispatchEvent(new Event("closed"));
  }
  audioTracks(): readonly WatchAudioTrack[] {
    return this.hls?.audioTracks.map((track, id) => ({ id, name: track.name, language: track.lang,
      channels: track.channels, selected: id === this.hls!.audioTrack })) ?? [];
  }
  selectAudioTrack(id: number): void {
    if (this.lifetime.signal.aborted || !Number.isInteger(id) || !this.hls?.audioTracks[id]) return;
    const { name, lang, assocLang, characteristics, channels, audioCodec } = this.hls.audioTracks[id];
    this.hls.setAudioOption({ name, lang, assocLang, characteristics, channels, audioCodec, flushImmediate: true });
  }
  private dispose(): void {
    if (this.lifetime.signal.aborted) return;
    this.releaseOutput();
    this.video.removeEventListener("volumechange", this.nativeVolumeChanged);
    this.detachOutput();
    this.lifetime.abort(); this.hls?.destroy(); this.mp4?.close(); this.dash?.close(); this.resource?.close();
    this.video.pause(); this.video.removeAttribute("src"); this.video.load(); this.video.remove();
  }
}

const loadWatchHls = () => import("./watch-hls");
type WatchHls = Awaited<ReturnType<typeof loadWatchHls>>;
let supportedHls: WatchHls | null = null;
let probingHls: Promise<WatchHls | null> | undefined;
export function probeWatchHls() {
  return probingHls ??= loadWatchHls().then(module => supportedHls = module.Hls.isSupported() ? module : null)
    .finally(() => { probingHls = undefined; });
}

export function peerWatchUnavailable(format?: WatchFormat) {
  if (format === "dash") return watchDashMediaSource() ? undefined : "watch_media_unsupported";
  if (format === "hls" && supportedHls || format === "file" && hasWatchMediaSource()) return undefined;
  return watchResourceUnavailable();
}

export function canReceivePeerWatch(format?: WatchFormat): boolean {
  return peerWatchUnavailable(format) === undefined;
}

export function needsPeerWatchProbe(format?: WatchFormat): boolean {
  return format === "hls" && !canReceivePeerWatch(format);
}

/** Native-supplied manifests resolve only opaque resources through their reader. */
export function createResourceWatchMedia(source: { resourceId: string; format: WatchFormat }, read: WatchByteReader,
  { deadline, timeline }: { deadline: WatchReadDeadline; timeline?: WatchTimeline }): HTMLVideoMedia {
  return new HTMLVideoMedia({ resourceId: source.resourceId, read, deadline }, source.format, timeline);
}

export { WATCH_MEDIA_RESPONSE_MS };

interface WatchHlsProbe {
  format: "hls";
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  prefetched: Uint8Array[];
  timeout: AbortController;
}

async function detectWatchFormat(url: string, signal: AbortSignal): Promise<WatchHlsProbe | { format: "dash" | "file" | "unknown" }> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), WATCH_MEDIA_RESPONSE_MS);
  const prefetched: Uint8Array[] = [];
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(url, { signal: anySignal([signal, timeout.signal]) });
    reader = response.body?.getReader();
    if (!response.ok) return { format: "unknown" };
    const contentType = response.headers.get("content-type") ?? "";
    if (/^application\/dash\+xml(?:\s*;|\s*$)/i.test(contentType)) return { format: "dash" };
    if (!/^(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl)(?:;|$)/i.test(contentType)) {
      if (!reader) return { format: "unknown" };
      const plain = new TextEncoder().encode("#EXTM3U");
      const withBom = new TextEncoder().encode("\uFEFF#EXTM3U");
      let marker = plain, offset = 0;
      while (offset < marker.length) {
        const chunk = await reader.read();
        if (chunk.done) return { format: "file" };
        prefetched.push(chunk.value);
        for (const byte of chunk.value) {
          if (offset === 0 && byte === withBom[0]) marker = withBom;
          if (byte !== marker[offset++]) return { format: "file" };
          if (offset === marker.length) break;
        }
      }
    }
    const probe: WatchHlsProbe = { format: "hls", reader, prefetched, timeout };
    reader = undefined; // The caller now owns the reader.
    return probe;
  } catch {
    signal.throwIfAborted();
    return { format: "unknown" };
  } finally {
    clearTimeout(timer);
    if (reader) await closeWatchReader(reader);
  }
}

async function closeWatchReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  await reader.cancel().catch(() => {});
  reader.releaseLock();
}

/** Native HLS has no cross-player date API: an explicit ended media playlist proves VOD. */
async function requireNativeHlsVod(url: string, signal: AbortSignal, probe?: WatchHlsProbe): Promise<void> {
  const timeout = probe?.timeout ?? new AbortController();
  const timer = setTimeout(() => timeout.abort(), WATCH_MEDIA_RESPONSE_MS);
  let reader = probe?.reader;
  const decoder = new TextDecoder(), parts: string[] = [];
  const append = (chunk: Uint8Array) => parts.push(decoder.decode(chunk, { stream: true }));
  try {
    if (!probe) {
      const response = await fetch(url, { signal: anySignal([signal, timeout.signal]) });
      reader = response.body?.getReader();
      if (!response.ok) throw new Error("watch_source_inspection_unavailable");
    }
    if (!reader) throw new Error("watch_source_inspection_unavailable");
    for (const chunk of probe?.prefetched ?? []) append(chunk);
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      append(chunk.value);
    }
  } finally {
    clearTimeout(timer);
    if (reader && !probe) await closeWatchReader(reader);
  }
  signal.throwIfAborted();
  parts.push(decoder.decode());
  const text = parts.join("");
  const { M3U8Parser, PlaylistLevelType } = await loadWatchHls();
  signal.throwIfAborted();
  if (!M3U8Parser.isMediaPlaylist(text)) throw new Error("watch_source_inspection_unavailable");
  const details = M3U8Parser.parseLevelPlaylist(text, url, 0, PlaylistLevelType.MAIN, 0, null);
  if (details.live || details.playlistParsingError || !details.fragments.length) throw new Error("watch_live_timeline_unsupported");
}

/** The App link owns the selected webpage and rejects outstanding reads on close. */
export interface AppPagePort {
  readonly id?: string;
  readonly selectedCandidateId?: string;
  readonly separateWindow?: boolean;
  showInRoom?(): void;
  read(candidateId?: string, originalPage?: boolean): Promise<WatchMediaState>;
  patch(value: WatchMediaPatch | Partial<WatchListening>, candidateId?: string, originalPage?: boolean): Promise<void>;
  listen(changed: (event: WatchMediaEvent) => void, candidateId?: string): () => void;
  focus(): Promise<void>;
  close(): void;
}
export class AppPageMedia implements WatchMedia {
  readonly presentation = { kind: "external" as const };
  page: AppPagePort | null = null;
  readonly opening: Promise<AppPagePort>;
  private lifetime = new AbortController();
  private listeners = new Set<(event: WatchMediaEvent) => void>();
  private unlisten?: () => void;
  constructor(page: AppPagePort | ((signal: AbortSignal) => Promise<AppPagePort>), private candidateId?: string, private release?: () => void) {
    if (typeof page !== "function") this.candidateId ??= page.selectedCandidateId;
    this.opening = Promise.resolve().then(() => typeof page === "function" ? page(this.lifetime.signal) : page).then(value => {
      if (this.lifetime.signal.aborted) { if (this.release) this.release(); else value.close(); throw new DOMException("Cancelled", "AbortError"); }
      this.page = value;
      this.bindCandidate(this.candidateId ?? value.selectedCandidateId);
      return value;
    });
    void this.opening.catch(() => {});
  }
  bindCandidate(candidateId?: string): void {
    if (this.candidateId && candidateId !== this.candidateId) throw new Error("page_candidate_unavailable");
    this.unlisten?.();
    this.candidateId = candidateId;
    this.unlisten = this.page?.listen(event => { for (const listener of this.listeners) listener(event); }, candidateId);
  }
  async read(): Promise<WatchMediaState> { return (await this.opening).read(this.candidateId, true); }
  setListening(value: Partial<WatchListening>): Promise<void> { return this.patch(value); }
  async patch(value: WatchMediaPatch | Partial<WatchListening>): Promise<void> {
    const page = await this.opening;
    this.lifetime.signal.throwIfAborted();
    await page.patch(value, this.candidateId, true);
  }
  ready(signal: AbortSignal): Promise<void> { return waitForWatchMedia(this, signal); }
  listen(changed: (event: WatchMediaEvent) => void): () => void { this.listeners.add(changed); return () => this.listeners.delete(changed); }
  close(): void { if (this.lifetime.signal.aborted) return; this.lifetime.abort(); this.unlisten?.(); this.listeners.clear(); if (this.release) this.release(); else this.page?.close(); }
}

/** Explicit sharer seeks land on available content without changing received anchors. */
export function watchSeekPosition(position: number, ranges: readonly (readonly [number, number])[], direction = 0): number {
  if (direction > 0) {
    const range = ranges.find(([, end]) => position <= end);
    return range ? Math.max(position, range[0]) : (ranges.at(-1)?.[1] ?? position);
  }
  if (direction < 0) {
    const range = ranges.findLast(([start]) => start <= position);
    return range ? Math.min(position, range[1]) : (ranges[0]?.[0] ?? position);
  }
  let nearest = position, distance = Infinity;
  for (const [start, end] of ranges) {
    const target = Math.max(start, Math.min(position, end)), delta = Math.abs(target - position);
    if (delta < distance) { nearest = target; distance = delta; }
  }
  return nearest;
}
