import { watchVideoFile } from "./watch-local-media";
import { debugEvent } from "../lib/debug";
import { abortable, anySignal } from "../lib/abort-signal";
import { playbackOutput } from "../media/playback-output";
import { requireVideoFrameCallbacks } from "../media/video-frame-proof";
import type Hls from "hls.js";
import type { WatchByteSource, WatchTimeline, WatchFormat } from "./protocol";
import { BACK_BUFFER_SECONDS, watchResourceUnavailable, hasWatchMediaSource, windowWatchReads, openWatchResource, playerMediaSource, watchReaderFailures, WATCH_MEDIA_RESPONSE_MS, type WatchByteReader, type WatchReadDeadline, type WatchResourceLease } from "./watch-resource";
import { RANGE_BYTES } from "../../shared/core-limits";
import { createWatchHlsLoader, watchHlsUrl } from "./watch-hls-loader";
import { isWatchMp4, WatchMp4Media } from "./watch-mp4-media";
import { watchElementFailure } from "./watch-media-failure";
import { WatchDashMedia } from "./watch-dash-media";
import { WatchHlsTimeline, type WatchLiveWindow } from "./watch-hls-timeline";

/** A sound or subtitle track inside a video. Which one plays is each person's own choice. */
export interface WatchTrack { id: number; name: string; language?: string; channels?: string; selected: boolean }
// Provider IDs belong to one load. Only reuse an unambiguous, named language across retries.
function matchingTrack(tracks: readonly WatchTrack[], choice?: WatchTrack): WatchTrack | undefined {
  if (!choice?.language || choice.language === "und") return;
  const matches = tracks.filter(track => track.language === choice.language &&
    track.name === choice.name && track.channels === choice.channels);
  return matches.length === 1 ? matches[0] : undefined;
}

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
export type WatchMediaEvent = "emptied" | "loadedmetadata" | "loadeddata" | "play" | "playing" | "pause" | "seeked" | "ratechange" | "volumechange" | "ended" | "waiting" | "error" | "blocked" | "closed" | "tracks" | "visibility-resumed" | "source-unavailable";

/** Local player access only. Domain clocks and shared playback belong to WatchPlayer. */
export type WatchPresentation = { kind: "video"; element: HTMLVideoElement; audio?: { muted: boolean } }
  | { kind: "embed"; element: HTMLElement; setVisible(visible: boolean, automaticPlayback?: boolean): void; mounted(): void }
  | { kind: "external" };

export interface WatchMedia {
  readonly localFile?: File;
  readonly page?: AppPagePort | null;
  readonly retainedByteSource?: WatchByteSource;
  setListening?(value: Partial<WatchListening>): Promise<void>;
  audioAvailable?(): boolean | undefined;
  readonly presentation?: WatchPresentation;
  readonly seekTolerance?: number;
  readonly seekEvents?: boolean;
  /** A hint for the first media request only. Metadata still owns the initial seek. */
  setStartPosition?(position: () => number): void;
  playbackAvailable?(): boolean;
  playbackRates?(): readonly number[];
  audioTracks?(): readonly WatchTrack[];
  selectAudioTrack?(id: number): void;
  subtitleTracks?(): readonly WatchTrack[];
  selectSubtitleTrack?(id: number | null): void;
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
  /** Settles once `read` can start. Every deadline of the player, its libraries and the reader begins after it. */
  ready?(): Promise<void>;
}

export function watchTimeRanges(ranges: TimeRanges): [number, number][] {
  return Array.from({ length: ranges.length }, (_, i) => [ranges.start(i), ranges.end(i)]);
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
  private startPosition?: () => number;
  setStartPosition(position: () => number): void {
    if (this.timeline !== "media" || this.lifetime.signal.aborted || this.initialDataReady || this.hls?.loadingEnabled) return;
    this.startPosition = position;
    if (this.hls) this.hls.config.startPosition = position();
  }
  private hlsTimeline?: WatchHlsTimeline;
  private resource?: WatchResourceLease;
  private file?: File;
  get localFile(): File | undefined { return this.file; }
  private mp4?: WatchMp4Media;
  private dash?: WatchDashMedia;
  private failure: Error | null = null;
  private directFile?: "file" | "unknown";
  get needsFinitePreview(): boolean { return this.directFile !== undefined; }
  private seekableRanges(): [number, number][] {
    return watchTimeRanges(this.video.seekable).filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start);
  }
  hasSeekableTimeline(position = this.video.currentTime): boolean {
    const { duration } = this.video;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || position < 0 || position > duration) return false;
    return this.seekableRanges().some(([start, end]) => start <= position && position <= end);
  }
  async resolveDirectPreview(signal: AbortSignal): Promise<boolean> {
    await abortable(this.setup, signal);
    if (!this.needsFinitePreview) return false;
    if (this.directFile === "file") await this.ready(signal);
    return this.directFile === "unknown" || !this.hasSeekableTimeline();
  }
  constructor(source: string | WatchResourceSource | File, format?: WatchFormat, private timeline?: WatchTimeline, allowDirectPreview = false) {
    this.video.addEventListener("volumechange", this.nativeVolumeChanged);
    this.syncOutput();
    if (this.detachOutput.getWaiting()) void this.detachOutput.ready.then(() => {
      if (!this.lifetime.signal.aborted) this.syncOutput();
    });
    this.video.playsInline = true;
    this.video.preload = "auto";
    this.setup = this.load(source, format, allowDirectPreview).catch(error => {
      if (this.lifetime.signal.aborted) return;
      this.failure = error instanceof Error ? error : new Error("watch_media_failed"); this.video.dispatchEvent(new Event("error"));
      throw error;
    });
    void this.setup.catch(() => {});
  }
  private async load(source: string | WatchResourceSource | File, format: WatchFormat | undefined, allowDirectPreview: boolean): Promise<void> {
    const signal = this.lifetime.signal;
    if (typeof source === "object" && !("resourceId" in source)) {
      this.file = source;
      this.directFile = "file";
      const url = URL.createObjectURL(source);
      signal.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
      this.video.src = url;
      return;
    }
    if (typeof source === "object" && source.ready) await abortable(source.ready(), signal);
    if (format === "dash") return this.openDash(source);
    if (format === "hls") return this.openHls(source);
    let url: string;
    if (typeof source === "object") {
      const peer = source;
      if (format === "file" && hasWatchMediaSource()) {
        const read = windowWatchReads(async (id, offset, length, signal) => {
          try { return await peer.read(id, offset, length, signal); }
          catch (error) {
            signal.throwIfAborted();
            throw error instanceof Error && watchReaderFailures.has(error.message) ? error : new Error("watch_media_failed");
          }
        }, "player");
        const first = await read(peer.resourceId, 0, RANGE_BYTES, signal);
        signal.throwIfAborted();
        if (isWatchMp4(first)) {
          const openMse = async (allowPartial = false) => {
            const mp4 = this.mp4 = new WatchMp4Media(this.video, peer.resourceId, read, first, signal, error => {
              this.failure = error; this.video.dispatchEvent(new Event("error"));
            });
            try { await mp4.open(allowPartial); }
            catch (error) {
              mp4.close(); this.mp4 = undefined; signal.throwIfAborted();
              throw error;
            }
          };
          try { await openMse(); return; }
          catch (error) {
            // Only the adapter can request another player. Failed reads and limits stay with their owner.
            if (!(error instanceof Error) || watchResourceUnavailable()
              || !["watch_mp4_native_preferred", "watch_mp4_mse_unavailable", "watch_mp4_parse_failed", "watch_media_unsupported"].includes(error.message)) throw error;
            try { this.resource = await openWatchResource(peer.resourceId, peer.read, peer.deadline, signal); }
            catch (registration) {
              signal.throwIfAborted();
              // An embedded browser may expose Service Workers but refuse registration.
              if (error.message !== "watch_mp4_native_preferred") throw registration;
              return openMse(true);
            }
          }
        }
      }
      this.resource ??= await openWatchResource(peer.resourceId, peer.read, peer.deadline, signal);
      url = this.resource.url;
    } else url = source;
    const detected = format ?? await detectWatchFormat(url, signal);
    signal.throwIfAborted();
    if (detected === "dash") return this.openDash(url);
    if (detected === "hls") return this.openHls(url);
    if (detected === "unknown" && this.timeline !== "media" && !allowDirectPreview)
      throw new Error("watch_source_inspection_unavailable");
    if (allowDirectPreview) this.directFile = detected;
    if (this.timeline === "program") throw new Error("watch_live_timeline_unsupported");
    this.video.src = url;
  }
  private async openHls(source: string | WatchResourceSource): Promise<void> {
    const { Hls, watchHlsFailure } = await import("./watch-hls");
    this.lifetime.signal.throwIfAborted();
    if (!Hls.isSupported()) throw new Error("watch_media_unsupported");
    const read = typeof source === "object" ? source.read : undefined;
    const hls = this.hls = new Hls({ backBufferLength: BACK_BUFFER_SECONDS, liveDurationInfinity: true, lowLatencyMode: false,
      ...(this.startPosition && { startPosition: this.startPosition() }),
      ...(read && { loader: createWatchHlsLoader(read, this.lifetime.signal) }) });
    // hls.js reads startPosition for autostart after MANIFEST_PARSED. A slow manifest can outlast a segment.
    hls.once(Hls.Events.MANIFEST_PARSED, () => {
      if (this.startPosition && !hls.loadingEnabled) hls.config.startPosition = this.startPosition();
      this.startPosition = undefined;
    });
    this.hlsTimeline = new WatchHlsTimeline(hls, this.timeline);
    for (const event of [Hls.Events.AUDIO_TRACKS_UPDATED, Hls.Events.AUDIO_TRACK_SWITCHING, Hls.Events.AUDIO_TRACK_SWITCHED,
      Hls.Events.SUBTITLE_TRACKS_UPDATED, Hls.Events.SUBTITLE_TRACK_SWITCH])
      hls.on(event, () => this.video.dispatchEvent(new Event("tracks")));
    hls.on(Hls.Events.ERROR, (_event, error) => {
      if (!error.fatal || this.lifetime.signal.aborted) return;
      const failure = watchHlsFailure(error, !!read);
      this.failure = new Error(failure === "watch_media_failed" ? watchElementFailure(this.video.error) ?? failure : failure); this.video.dispatchEvent(new Event("error"));
    });
    hls.loadSource(typeof source === "string" ? source : watchHlsUrl(source.resourceId)); hls.attachMedia(this.video);
  }
  private async openDash(source: string | WatchResourceSource): Promise<void> {
    if (this.timeline === "program") throw new Error("watch_live_timeline_unsupported");
    const dash = this.dash = new WatchDashMedia(this.video, source, this.lifetime.signal, error => {
      this.failure = error; this.video.dispatchEvent(new Event("error"));
    });
    await dash.open(() => this.startPosition?.());
  }
  private playbackError(): Error | null {
    if (this.failure) return this.failure;
    const code = watchElementFailure(this.video.error);
    if (code === "watch_media_unplayable" && this.resource?.failure) return new Error(this.resource.failure);
    return code ? new Error(code) : null;
  }
  async read(): Promise<WatchMediaState> {
    await this.setup;
    const video = this.video;
    const error = this.playbackError();
    if (error) throw error;
    const program = video.readyState >= 1 ? this.hlsTimeline?.read(video) : null;
    const timeline = program ?? { position: video.currentTime, buffered: watchTimeRanges(video.buffered) };
    return { ...timeline, paused: video.paused, rate: video.playbackRate,
      duration: program ? null : Number.isFinite(video.duration) ? video.duration : null, readyState: video.readyState, ended: video.ended };
  }
  async patch(value: WatchMediaPatch): Promise<void> {
    await this.setup;
    this.lifetime.signal.throwIfAborted();
    if (value.position !== undefined) {
      if (this.mp4) this.mp4.seekTo(value.position);
      else this.video.currentTime = this.directFile ? watchSeekPosition(value.position, this.seekableRanges(), value.position - this.video.currentTime)
        : this.hlsTimeline?.localPosition(value.position) ?? value.position;
    }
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
        this.failure = this.playbackError() ?? new Error("watch_media_failed");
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
    for (const event of ["loadedmetadata", "loadeddata", "play", "playing", "pause", "seeked", "ratechange", "volumechange", "ended", "waiting", "error", "blocked", "closed", "tracks"] as const)
      this.video.addEventListener(event, () => changed(event), { signal: lifetime.signal });
    return () => lifetime.abort();
  }
  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.dispose();
    this.video.dispatchEvent(new Event("closed"));
  }
  private chosenAudio?: WatchTrack;
  private chosenSubtitle?: WatchTrack | null;
  // A second retry may replace this download before its tracks become available.
  inheritTrackChoices(previous: HTMLVideoMedia): void {
    this.chosenAudio = previous.chosenAudio;
    this.chosenSubtitle = previous.chosenSubtitle;
  }
  restoreTracks(previous: HTMLVideoMedia = this): void {
    if (this.lifetime.signal.aborted) return;
    const audio = previous.chosenAudio && matchingTrack(this.audioTracks(), previous.chosenAudio);
    if (audio) this.selectAudioTrack(audio.id);
    // Selecting audio can change the provider's automatic subtitle selection.
    const subtitle = previous.chosenSubtitle;
    if (subtitle === null) this.selectSubtitleTrack(null);
    else if (subtitle) {
      const track = matchingTrack(this.subtitleTracks(), subtitle);
      if (track) this.selectSubtitleTrack(track.id);
    }
  }
  /** Fails a video that only waits. Chrome shares one download between the players of an address, so a new player
      would wait for the same answer.
      https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/media/multi_buffer.cc */
  giveUp(): void {
    this.failure = new Error("watch_media_unavailable");
    this.dispose();
    this.video.dispatchEvent(new Event("error"));
  }
  audioTracks(): readonly WatchTrack[] {
    return this.dash?.audioTracks() ?? this.hls?.audioTracks.map((track, id) => ({ id, name: track.name, language: track.lang,
      channels: track.channels, selected: id === this.hls!.audioTrack })) ?? [];
  }
  selectAudioTrack(id: number): void {
    if (this.lifetime.signal.aborted) return;
    const tracks = this.audioTracks();
    const choice = tracks.find(track => track.id === id);
    if (!choice) return;
    this.chosenAudio = matchingTrack(tracks, choice);
    this.dash?.selectAudioTrack(id);
    if (!this.hls?.audioTracks[id]) return;
    const { name, lang, assocLang, characteristics, channels, audioCodec } = this.hls.audioTracks[id];
    this.hls.setAudioOption({ name, lang, assocLang, characteristics, channels, audioCodec, flushImmediate: true });
  }
  subtitleTracks(): readonly WatchTrack[] {
    return this.dash?.subtitleTracks() ?? this.hls?.subtitleTracks.map((track, id) => ({ id, name: track.name, language: track.lang,
      selected: id === this.hls!.subtitleTrack })) ?? [];
  }
  selectSubtitleTrack(id: number | null): void {
    if (this.lifetime.signal.aborted) return;
    const tracks = this.subtitleTracks();
    const choice = tracks.find(track => track.id === id);
    if (id !== null && !choice) return;
    this.chosenSubtitle = id === null ? null : matchingTrack(tracks, choice);
    this.dash?.selectSubtitleTrack(id);
    if (this.hls) this.hls.subtitleTrack = id ?? -1;
  }
  private dispose(): void {
    if (this.lifetime.signal.aborted) return;
    this.releaseOutput();
    this.video.removeEventListener("volumechange", this.nativeVolumeChanged);
    this.detachOutput();
    this.lifetime.abort(); this.hls?.destroy(); this.mp4?.close(); this.dash?.close(); this.resource?.close();
    this.file = undefined;
    this.video.pause(); this.video.removeAttribute("src"); this.video.load(); this.video.remove();
  }
}

export async function prepareWatchFile(file: File, signal: AbortSignal): Promise<HTMLVideoMedia> {
  const started = performance.now();
  let stage: "header" | "player" | "timeline" = "header";
  let media: HTMLVideoMedia | undefined;
  let readyState: number | undefined;
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    // ready() resets the element on failure. Sample before aborting the load.
    readyState = media?.video.readyState;
    timeout.abort();
  }, WATCH_MEDIA_RESPONSE_MS);
  try {
    const preparing = anySignal([signal, timeout.signal]);
    const source = await watchVideoFile(file, preparing);
    preparing.throwIfAborted();
    stage = "player";
    media = new HTMLVideoMedia(source, "file", "media");
    await media.ready(preparing);
    preparing.throwIfAborted();
    stage = "timeline";
    if (!media.video.videoWidth || !media.video.videoHeight || !media.hasSeekableTimeline())
      throw new Error("watch_file_unsupported");
    return media;
  } catch (error) {
    media?.close();
    signal.throwIfAborted();
    const code = error instanceof Error ? error.message : "";
    const unsupported = ["watch_file_unsupported", "watch_media_unplayable",
      "watch_media_decode_failed", "browser_update_required"].includes(code);
    // FileReader and media errors can contain private paths. Record only fixed categories.
    const reason = timeout.signal.aborted ? "timeout" : code === "watch_media_decode_failed" ? "decode"
      : unsupported ? "unsupported" : stage === "header" ? "read" : "unavailable";
    debugEvent("watch", "file-prepare-failed", {
      stage, reason, durationMs: Math.round(performance.now() - started),
      ...(readyState === undefined ? {} : { readyState }),
    });
    throw new Error(unsupported ? "watch_file_unsupported" : "watch_file_unavailable");
  } finally {
    clearTimeout(timer);
    timeout.abort();
  }
}

export function peerWatchUnavailable(format?: WatchFormat) {
  if (format === "hls" || format === "dash") return playerMediaSource() ? undefined : "watch_media_unsupported";
  if (format === "file" && hasWatchMediaSource()) return undefined;
  return watchResourceUnavailable();
}

export function canReceivePeerWatch(format?: WatchFormat): boolean {
  return peerWatchUnavailable(format) === undefined;
}

/** Native-supplied manifests resolve only opaque resources through their reader. */
export function createResourceWatchMedia(source: { resourceId: string; format: WatchFormat }, read: WatchByteReader,
  timeline?: WatchTimeline, ready?: () => Promise<void>): HTMLVideoMedia {
  return new HTMLVideoMedia({ resourceId: source.resourceId, read, deadline: "reader", ready }, source.format, timeline);
}

async function detectWatchFormat(url: string, signal: AbortSignal): Promise<WatchFormat | "unknown"> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), WATCH_MEDIA_RESPONSE_MS);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(url, { signal: anySignal([signal, timeout.signal]) });
    reader = response.body?.getReader();
    if (!response.ok) return "unknown";
    const contentType = response.headers.get("content-type") ?? "";
    if (/^application\/dash\+xml(?:\s*;|\s*$)/i.test(contentType)) return "dash";
    if (/^(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl)(?:;|$)/i.test(contentType)) return "hls";
    if (!reader) return "unknown";
    const plain = new TextEncoder().encode("#EXTM3U");
    const withBom = new TextEncoder().encode("\uFEFF#EXTM3U");
    let marker = plain, offset = 0;
    while (offset < marker.length) {
      const chunk = await reader.read();
      if (chunk.done) return "file";
      for (const byte of chunk.value) {
        if (offset === 0 && byte === withBom[0]) marker = withBom;
        if (byte !== marker[offset++]) return "file";
        if (offset === marker.length) break;
      }
    }
    return "hls";
  } catch {
    signal.throwIfAborted();
    return "unknown";
  } finally {
    clearTimeout(timer);
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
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
