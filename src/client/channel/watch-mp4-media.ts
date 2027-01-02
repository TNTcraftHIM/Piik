import { anySignal } from "../lib/abort-signal";
import type { ISOFile, Movie, Track } from "mp4box";
import { RANGE_BYTES, READ_WINDOW, WATCH_MEDIA_FRAGMENT_BYTES } from "../../shared/core-limits";
import { createWatchMp4Parser } from "./watch-mp4-parser";
import { readWatchWindows } from "./watch-read-windows";
import { BACK_BUFFER_SECONDS, FORWARD_BUFFER_SECONDS, hasWatchMediaSource, watchResourceUnavailable, type WatchByteReader, type WatchByteResult } from "./watch-resource";
import { watchElementFailure } from "./watch-media-failure";

// Bounds what the parser and its append queue hold. The browser bounds the media buffer itself.
const MAX_BUFFER_BYTES = WATCH_MEDIA_FRAGMENT_BYTES;
/** Media that begins within this time also shows its first picture for the positions before it, as Chromium's `kSeekToStartFudgeRoom` does. */
const MEDIA_START_SECONDS = 1;

/** Content facts select MP4; a generic file source is not a container declaration. */
export function isWatchMp4(first: WatchByteResult): boolean {
  if (/^(?:video|audio|application)\/mp4(?:;|$)/i.test(first.mimeType)) return true;
  const bytes = first.bytes, view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset + 8 <= bytes.length;) {
    const size = view.getUint32(offset);
    if (String.fromCharCode(...bytes.subarray(offset + 4, offset + 8)) === "ftyp" && size >= 16) return true;
    if (size < 8 || offset + size > bytes.length) break;
    offset += size;
  }
  return false;
}

function waitEvent(target: EventTarget, type: string, signal: AbortSignal, start?: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { target.removeEventListener(type, done); signal.removeEventListener("abort", abort); };
    const done = () => { cleanup(); resolve(); };
    const abort = () => { cleanup(); reject(signal.reason); };
    target.addEventListener(type, done, { once: true }); signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else { try { start?.(); } catch (error) { cleanup(); reject(error); } }
  });
}

// A cancelled seek can leave an updateend queued from the previous operation.
// Wait for the current remove or append to finish before touching the buffer.
async function updateBuffer(buffer: SourceBuffer, signal: AbortSignal, start?: () => void): Promise<void> {
  if (start) await waitEvent(buffer, "updateend", signal, start);
  while (buffer.updating) await waitEvent(buffer, "updateend", signal);
  signal.throwIfAborted();
}

interface Append { trackId: number; sampleNumber: number; bytes: ArrayBuffer }

function truncatedMediaData(parser: ISOFile, size: number): boolean {
  const box = parser.parsingMdat;
  return box?.start !== undefined && box.start + box.size > size;
}

/** Index original ISO BMFF fragments. Re-segmenting would discard the clocks after the first tfdt. */
class Recording {
  parsed = 0;
  private readonly starts: { time: number; audio: number; offset: number }[] = [];
  private samples = 0;
  private constructor(private track: Track, private audio?: Track) {}

  static from(parser: ISOFile, tracks: Track[]): Recording | undefined {
    const first = parser.moofs[0], [video, audio] = tracks;
    if (!first || first.trafs.length !== tracks.length || video?.type !== "video"
      || !parser.getTrackSamplesInfo(video.id)[0]?.is_sync) return;
    // Only use movie-fragment relative addressing with one muxed SourceBuffer.
    for (const track of tracks) {
      const part = first.trafs.find(traf => traf.tfhd.track_id === track.id);
      if (!part?.tfdt || !(part.tfhd.flags & 0x020000)
        || (part.tfhd.flags & 1) || !(part.truns[0]?.flags & 1)) return;
    }
    return new Recording(video, audio);
  }

  observe(parser: ISOFile, end: number): void {
    this.parsed = end;
    const samples = parser.getTrackSamplesInfo(this.track.id);
    while (this.samples < samples.length) {
      const sample = samples[this.samples++];
      if (!sample.is_sync || sample.number_in_traf !== 0 || !sample.moof_number) continue;
      const fragment = parser.moofs[sample.moof_number - 1];
      const traf = fragment.trafs.find(value => value.tfhd.track_id === this.track.id);
      if (fragment.start === undefined || !traf?.tfdt) continue;
      const time = (traf.tfdt.baseMediaDecodeTime + sample.cts - sample.dts) / sample.timescale;
      const audio = this.audio;
      const clock = audio && fragment.trafs.find(value => value.tfhd.track_id === audio.id)?.tfdt;
      if (audio && !clock) continue;
      this.starts.push({ time, audio: audio && clock ? clock.baseMediaDecodeTime / audio.timescale : time, offset: fragment.start });
    }
  }

  before(time: number) {
    for (let i = this.starts.length - 1; i >= 0; i--) {
      const start = this.starts[i];
      if (start.time > time || start.audio > time) continue;
      // A later audio base may need the preceding fragment to decode through the seek point.
      if (i && start.audio > start.time) return this.starts[i - 1];
      return start;
    }
    return { time: 0, offset: 0 };
  }
}

/** GPAC owns MP4 indexing/fragmentation; this player owns its single MSE buffer. */
export class WatchMp4Media {
  private lifetime = new AbortController();
  private signal: AbortSignal;
  private operation = new AbortController();
  private work: Promise<void> = Promise.resolve();
  private opening: { resolve(): void; reject(error: unknown): void } | null = null;
  private mp4box?: typeof import("mp4box");
  private parser: ISOFile | null = null;
  private mediaSource?: MediaSource;
  private buffer?: SourceBuffer;
  private url?: string;
  private tracks: Track[] = [];
  private recording?: Recording;
  private awaitingFragment = false;
  private released = new Map<number, number>();
  private appends: Append[] = [];
  private appendBytes = 0;
  private seek = () => {
    const time = this.video.currentTime;
    for (let i = 0; i < this.video.buffered.length; i++)
      if (time >= this.video.buffered.start(i) && time <= this.video.buffered.end(i)) return;
    if (this.buffer) this.start("seek");
  };
  private mediaError = () => this.fail(new Error(watchElementFailure(this.video.error) ?? "watch_media_failed"));
  private retire = () => this.close();

  seekTo(position: number): void {
    // Without a duration the browser would clamp an out-of-buffer seek before dispatching "seeking".
    const source = this.mediaSource;
    if (source?.readyState === "open" && source.duration === Infinity && Number.isFinite(position) && position > 0)
      source.setLiveSeekableRange?.(0, position);
    this.video.currentTime = position;
  }

  constructor(private video: HTMLVideoElement, private resourceId: string, private read: WatchByteReader<number>,
    private first: WatchByteResult, lifetime: AbortSignal, private failed: (error: Error) => void) {
    this.signal = anySignal([this.lifetime.signal, lifetime]);
    this.signal.addEventListener("abort", this.retire, { once: true });
  }

  async open(allowPartial = false): Promise<void> {
    this.signal.throwIfAborted();
    if (!hasWatchMediaSource()) throw new Error("watch_mp4_mse_unavailable");
    if (this.first.totalSize === null || !Number.isSafeInteger(this.first.totalSize) || this.first.totalSize < this.first.bytes.length)
      throw new Error("watch_media_size_unavailable");
    const mp4box = await import("mp4box").catch(error => {
      this.signal.throwIfAborted();
      throw new Error("watch_media_unsupported", { cause: error });
    });
    this.signal.throwIfAborted();
    this.mp4box = mp4box;
    const mediaSource = this.mediaSource = new MediaSource();
    this.url = URL.createObjectURL(mediaSource);
    await waitEvent(mediaSource, "sourceopen", this.signal, () => { this.video.src = this.url!; });
    this.signal.throwIfAborted();
    this.parser = createWatchMp4Parser(this.mp4box);
    this.parser.onError = (module, message) => this.fail(new Error("watch_mp4_parse_failed", { cause: new Error(`${module}: ${message}`) }));
    this.parser.onReady = info => this.metadata(info, allowPartial);
    this.parser.onSegment = (trackId, _user, bytes, sampleNumber) => {
      this.appends.push({ trackId, sampleNumber, bytes }); this.appendBytes += bytes.byteLength;
    };
    this.video.addEventListener("seeking", this.seek);
    this.video.addEventListener("error", this.mediaError);
    await new Promise<void>((resolve, reject) => { this.opening = { resolve, reject }; this.start("open"); });
  }

  private metadata(info: Movie, allowPartial: boolean): void {
    if (this.lifetime.signal.aborted || !this.parser || !this.mediaSource) return;
    this.tracks = [info.videoTracks[0], info.audioTracks[0]].filter((track): track is Track => !!track);
    const mime = `video/mp4; codecs="${this.tracks.map(track => track.codec).join(",")}"`;
    if (this.tracks.some(track => this.parser!.getTrackSamplesInfo(track.id).some(sample => sample.size > MAX_BUFFER_BYTES))) {
      this.fail(new Error("watch_resource_limit")); return;
    }
    // A short file is a source failure even when the native player supports the format.
    if (truncatedMediaData(this.parser, this.first.totalSize!)
      || info.isFragmented && this.first.bytes.length === this.first.totalSize && this.tracks.length
        && this.tracks.every(track => !this.parser!.getTrackSamplesInfo(track.id).length)) {
      this.fail(new Error("watch_media_truncated")); return;
    }
    if (!this.tracks.length || !MediaSource.isTypeSupported(mime)) { this.fail(new Error("watch_mp4_mse_unavailable")); return; }
    // A browser can seek unindexed fragments and recognize sound tracks that mp4box cannot name.
    const partial = info.isFragmented || info.tracks.some(track => track.type !== "audio"
      && this.parser!.getTrackById(track.id).mdia.hdlr.handler === "soun");
    if (partial && !allowPartial && !watchResourceUnavailable()) { this.fail(new Error("watch_mp4_native_preferred")); return; }
    try {
      this.buffer = this.mediaSource.addSourceBuffer(mime);
      this.buffer.addEventListener("error", this.mediaError);
      if (info.duration > 0) this.mediaSource.duration = info.duration / info.timescale;
      this.awaitingFragment = info.isFragmented && info.isProgressive && info.brands.includes("iso6")
        && info.tracks.length === this.tracks.length && this.tracks[0]?.type === "video"
        && this.parser.moov.traks.every(t => t.mdia.minf.stbl.stsz?.sample_count === 0);
      if (!this.awaitingFragment) this.segment(this.parser);
    } catch (error) {
      this.fail(error instanceof DOMException && error.name === "NotSupportedError" ? new Error("watch_mp4_mse_unavailable", { cause: error }) : error);
    }
  }

  private segment(parser: ISOFile): void {
    for (const track of this.tracks) parser.setSegmentOptions(track.id, null, { nbSamples: 30, rapAlignement: false });
    const init = parser.initializeSegmentation();
    this.appends.push({ trackId: 0, sampleNumber: 0, bytes: init.buffer }); this.appendBytes += init.buffer.byteLength;
    parser.start();
  }

  private start(action: "open" | "seek"): void {
    const previous = this.work;
    this.operation.abort();
    const operation = this.operation = new AbortController();
    const signal = anySignal([this.signal, operation.signal]);
    this.work = (async () => {
      await previous;
      signal.throwIfAborted();
      const parser = this.parser!;
      let offset = 0;
      if (action === "seek") {
        parser.stop(); this.appends = []; this.appendBytes = 0;
        const buffer = this.buffer!;
        if (buffer.updating) await updateBuffer(buffer, signal);
        this.releaseAll();
        if (this.recording && this.mediaSource?.readyState === "open") buffer.abort();
        if (buffer.buffered.length) {
          await updateBuffer(buffer, signal, () => buffer.remove(0, Infinity));
        }
        // Another seek can land inside the old buffered range while removal is pending.
        const position = this.video.currentTime;
        if (this.recording) {
          offset = this.recording.before(position).offset;
        } else {
          offset = parser.seek(position, true).offset;
          parser.start();
        }
      }
      await this.pump(offset, signal, action === "open");
    })().catch(error => { if (!signal.aborted) this.fail(error); });
  }

  private async pump(offset: number, signal: AbortSignal, initial: boolean): Promise<void> {
    const parser = this.parser!, size = this.first.totalSize!;
    const { MP4BoxBuffer } = this.mp4box!;
    // The first complete fragment may straddle a range. Keep only the contiguous opening prefix
    // until the parser can tell whether the recording is safe to append without re-segmenting.
    const prefix: ArrayBuffer[] = [];
    let prefixBytes = 0;
    const append = (bytes: Uint8Array, start: number) => {
      const end = start + bytes.length;
      const parsed = this.recording?.parsed ?? start;
      const data = bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer : Uint8Array.from(bytes).buffer;
      let next = parsed;
      try {
        if (end > parsed) {
          const fresh = parsed === start ? data : data.slice(parsed - start);
          next = parser.appendBuffer(MP4BoxBuffer.fromArrayBuffer(fresh, parsed));
        }
        if (this.awaitingFragment && parser.moofs.length) {
          this.awaitingFragment = false;
          this.recording = Recording.from(parser, this.tracks);
          if (!this.recording) this.segment(parser);
        }
      } catch (cause) { throw new Error("watch_mp4_parse_failed", { cause }); }
      signal.throwIfAborted();
      if (this.recording) {
        if (end > parsed) this.recording.observe(parser, end);
        prefix.push(data);
        for (const part of prefix) {
          this.appends.push({ trackId: 0, sampleNumber: 0, bytes: part });
          this.appendBytes += part.byteLength;
        }
        prefix.length = 0;
        return end;
      }
      if (!this.buffer || this.awaitingFragment) {
        if (start === prefixBytes && !parser.hasIncompleteMdat()) {
          prefixBytes += bytes.length;
          if (prefixBytes > MAX_BUFFER_BYTES) throw new Error("watch_resource_limit");
          prefix.push(data);
        }
        // Before moov, GPAC may skip mdat but needs other boxes contiguously.
        if (next > end && !parser.hasIncompleteMdat()) return end;
      } else {
        prefix.length = 0;
        // Once no selected sample needs data, GPAC can return an old parse offset.
        // Skip only the unused tail of this mdat. The next box may add samples.
        if (next < end && parser.parsingMdat && parser.lastBoxStartPosition >= end
          && parser.fragmentedTracks.every(({ trak }) => trak.nextSample === trak.samples.length)) {
          return parser.lastBoxStartPosition;
        }
      }
      return next;
    };
    let parseBytes = 0;
    if (initial) {
      offset = append(this.first.bytes, 0);
      parseBytes = this.first.bytes.length;
      if (parser.getAllocatedSampleDataSize() + this.appendBytes > MAX_BUFFER_BYTES) throw new Error("watch_resource_limit");
      await this.drain(signal);
    }
    while (offset < size) {
      let next = offset;
      for await (const window of readWatchWindows(this.read, this.resourceId, { start: offset, end: size, size }, signal)) {
        await this.backpressure(signal);
        next = append(window.bytes, window.offset);
        if (!this.buffer) parseBytes += window.bytes.length;
        if (parseBytes > MAX_BUFFER_BYTES || parser.getAllocatedSampleDataSize() + this.appendBytes > MAX_BUFFER_BYTES)
          throw new Error("watch_resource_limit");
        await this.drain(signal);
        // A metadata-tail read can return to an earlier media offset without ending playback.
        const end = window.offset + window.bytes.length;
        // Keep the adjacent pipeline for small interleaving gaps already covered by its windows.
        if (next < end || next >= end + READ_WINDOW * RANGE_BYTES) break;
      }
      signal.throwIfAborted(); offset = next;
    }
    if (parser.moovStartFound && !parser.moov || truncatedMediaData(parser, size) || this.awaitingFragment
      || this.recording && parser.lastBoxStartPosition < size)
      throw new Error("watch_media_truncated");
    try { parser.flush(); } catch (cause) { throw new Error("watch_mp4_parse_failed", { cause }); }
    await this.drain(signal);
    // An init segment alone cannot bring a video element to HAVE_CURRENT_DATA.
    if (initial && this.buffer && (this.opening || this.tracks.some(track => {
      const last = parser.getTrackSamplesInfo(track.id).at(-1);
      return last && last.offset + last.size > size;
    }))) throw new Error("watch_media_truncated");
    if (this.mediaSource?.readyState === "open") this.mediaSource.endOfStream();
    if (this.opening) throw new Error("watch_mp4_parse_failed");
    // Input EOF does not end buffer ownership: playback can still leave old media behind.
    while (!this.video.ended) {
      await waitEvent(this.video, "timeupdate", signal);
      await this.prune(signal);
      // SourceBuffer.remove reopens an ended MediaSource; keep its input complete.
      if (this.mediaSource?.readyState === "open") this.mediaSource.endOfStream();
    }
  }

  private async drain(signal: AbortSignal): Promise<void> {
    const buffer = this.buffer;
    if (!buffer) return;
    while (this.appends.length) {
      signal.throwIfAborted();
      if (buffer.updating) await updateBuffer(buffer, signal);
      const append = this.appends[0]!;
      try {
        await updateBuffer(buffer, signal, () => buffer.appendBuffer(append.bytes));
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;
        // No playback can free space before the first playable segment or in a gap.
        if (this.bufferedAhead() <= 0) throw new Error("watch_resource_limit", { cause: error });
        // Let the player use what already fits, even if the first batch still has segments queued.
        this.opening?.resolve(); this.opening = null;
        await waitEvent(this.video, "timeupdate", signal);
        await this.prune(signal);
        continue;
      }
      this.appends.shift(); this.appendBytes -= append.bytes.byteLength;
      if (append.trackId) this.release(append.trackId, append.sampleNumber);
    }
    if (this.released.size || this.recording && buffer.buffered.length) { this.opening?.resolve(); this.opening = null; }
  }

  private bufferedAhead(): number {
    const { buffered, currentTime, paused, readyState } = this.video;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.end(i) <= currentTime) continue;
      // The media itself can start slightly after the position. Playing needs future data; a paused picture needs only the current frame.
      const start = buffered.start(i);
      if (currentTime < start && !(i === 0 && start < MEDIA_START_SECONDS && readyState >= (paused ? 2 : 3))) return 0;
      return buffered.end(i) - Math.max(start, currentTime);
    }
    return 0;
  }

  private async backpressure(signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      await this.prune(signal);
      if (this.bufferedAhead() < FORWARD_BUFFER_SECONDS) break;
      await waitEvent(this.video, "timeupdate", signal);
    }
  }

  private async prune(signal: AbortSignal): Promise<void> {
    const buffer = this.buffer;
    if (!buffer) return;
    const cutoff = this.video.currentTime - BACK_BUFFER_SECONDS;
    if (cutoff <= 0 || !buffer.buffered.length) return;
    // Removing through dependent frames can evict future video; trim only at an earlier RAP.
    const videoTrack = this.tracks.find(track => track.type === "video");
    let before = cutoff;
    if (this.recording) before = this.recording.before(cutoff).time;
    else if (videoTrack) {
      before = 0;
      for (const sample of this.parser!.getTrackSamplesInfo(videoTrack.id)) {
        const time = sample.cts / sample.timescale;
        if (time > cutoff) break;
        if (sample.is_sync) before = time;
      }
    }
    if (before > buffer.buffered.start(0) + 0.001) {
      if (buffer.updating) await updateBuffer(buffer, signal);
      await updateBuffer(buffer, signal, () => buffer.remove(0, before));
    }
  }

  private release(trackId: number, sampleNumber: number): void {
    const parser = this.parser!, track = parser.getTrackById(trackId);
    for (let i = this.released.get(trackId) ?? 0; i < sampleNumber; i++) parser.releaseSample(track, i);
    this.released.set(trackId, sampleNumber);
  }

  private releaseAll(): void {
    if (!this.parser || this.recording) return;
    for (const track of this.tracks) this.release(track.id, this.parser.getTrackSamplesInfo(track.id).length);
    this.released.clear();
  }

  private fail(reason: unknown): void {
    if (this.lifetime.signal.aborted) return;
    const error = reason instanceof Error ? reason : new Error("watch_media_failed");
    const opening = this.opening; this.opening = null; opening?.reject(error);
    this.close();
    if (!opening) this.failed(error);
  }

  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.signal.removeEventListener("abort", this.retire);
    this.opening?.reject(new DOMException("Cancelled", "AbortError")); this.opening = null;
    this.video.removeEventListener("seeking", this.seek); this.video.removeEventListener("error", this.mediaError);
    this.parser?.stop(); this.releaseAll(); this.parser = null;
    this.recording = undefined;
    this.appends = []; this.appendBytes = 0;
    if (this.buffer) this.buffer.removeEventListener("error", this.mediaError);
    if (this.url) { this.video.removeAttribute("src"); this.video.load(); URL.revokeObjectURL(this.url); }
    this.buffer = undefined; this.mediaSource = undefined;
  }
}
