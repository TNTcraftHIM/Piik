import { debugError, debugEvent } from "../lib/debug";
import { MAX_WATCH_RATE } from "../../shared/core-limits";
import { watchPlaybackSchema, type WatchByteSource, type WatchPlayback, type WatchMode } from "./protocol";
import { watchSeekPosition, type WatchListening, type WatchMedia, type WatchMediaPatch, type WatchMediaState } from "./watch-media";

const mediaFailure = (error?: unknown): string => error instanceof Error && error.message ? error.message : "watch_media_failed";
const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
const DRIFT_TOLERANCE_SECONDS = 0.35;
// A short reload after a seek can consume the drift that the seek would correct.
// https://github.com/VideoTogether/VideoTogether/blob/3c61f12/source/extension/vt.js#L3488-L3497
const PLAYING_DRIFT_TOLERANCE_SECONDS = 1;
const FORCED_SEEK_TOLERANCE_SECONDS = 0.12;
const retiredSource = Symbol("selected source retired");
const EXTERNAL_PRESENTATION = Object.freeze({ kind: "external" as const });
export type WatchClockIntent = "join" | "refresh";

export function watchPosition(playback: Omit<WatchPlayback, "timeline">, now: number): number {
  return playback.position + (playback.paused ? 0 : Math.max(0, now - playback.anchorTime) / 1000 * playback.rate);
}

/** One activity owns its local player, domain clock and operation queue. */
export class WatchPlayer {
  get presentation() { return this.media.presentation ?? EXTERNAL_PRESENTATION; }
  get video(): HTMLVideoElement | null { return this.presentation.kind === "video" ? this.presentation.element : null; }
  readonly presentationKey = crypto.randomUUID();
  mode: WatchMode | null = null;
  /** The route this player took over from when that one failed. */
  fallbackFrom: WatchMode | null = null;
  stopRequested = false;
  /** The owner's forwarding choice survives a temporary loss of the room grant. */
  forwarding: { desired?: WatchByteSource } = {};
  blockedReason: "autoplay" | "local-seek" | null = null;
  get blocked(): boolean { return this.blockedReason !== null; }
  private displacedWithoutRange = false;
  private stall: "waiting" | { position: number } | null = null;
  get resyncAvailable(): boolean {
    return this.displacedWithoutRange && !this.error && !this.blocked && !this.waitingForPicture &&
      this.offset !== null && this.alignedPlayback === this.playback &&
      (this.localState?.readyState ?? 0) >= HAVE_FUTURE_DATA && this.media.playbackAvailable?.() !== false;
  }
  // A numeric failure belongs only to the rate this player could not apply.
  private failure: string | number | typeof retiredSource | null = null;
  private updateFailed = false;
  get error(): string | null { return typeof this.failure === "number" ? "watch_media_unsupported"
    : this.failure === retiredSource ? "watch_source_unavailable" : this.failure ?? (this.updateFailed ? "watch_update_failed" : null); }
  set error(value: string | null) { this.setFailure(value); }
  private localState: WatchMediaState | null = null;
  get mediaState(): Readonly<WatchMediaState> | null { return this.localState; }
  private mediaListeners = new Set<() => void>();
  subscribeMedia = (listener: () => void) => {
    this.mediaListeners.add(listener);
    return () => { this.mediaListeners.delete(listener); };
  };
  private offset: number | null = null;
  /** The round trip of the reply the offset came from. The true offset lies within half of it either way. */
  private offsetSpan = 0;
  private playback: WatchPlayback | null = null;
  private alignedPlayback: WatchPlayback | null = null;
  private prepared = false;
  private readonly startedAt = new Date().toISOString();
  private readyAt: string | null = null;
  get diagnosticState() {
    const observed = this.localState, requested = this.playback, now = performance.now();
    const targetPosition = requested && this.offset !== null ? Math.min(watchPosition(requested, now + this.offset),
      requested.timeline === "program" ? Infinity : observed?.duration ?? Infinity) : null;
    const currentRange = observed?.buffered?.find(([start, end]) => start <= observed.position && observed.position < end);
    return { route: this.diagnostic?.route, surface: this.presentation.kind,
      playerId: this.presentationKey, owner: this.owner,
      phase: this.signal.aborted ? "retired" : this.error ? "failed" : this.prepared ? "ready" : "preparing",
      startedAt: this.startedAt, readyAt: this.readyAt, presentedFrame: this.presented,
      readyState: this.video?.readyState ?? observed?.readyState ?? null,
      error: this.error, blockedReason: this.blockedReason, updateFailed: this.updateFailed,
      sourceUnavailable: this.failure === retiredSource, buffering: this.buffering, ownerWaiting: this.ownerWaiting,
      stopRequested: this.stopRequested,
      observed: observed ? { timeline: observed.live ? "program" : "media", position: observed.position,
        paused: observed.paused, rate: observed.rate, ended: observed.ended, duration: observed.duration,
        readyState: observed.readyState, ageMs: Math.max(0, now - this.observedAt) } : null,
      requested: requested ? { timeline: requested.timeline, position: requested.position, paused: requested.paused,
        rate: requested.rate, anchorTime: requested.anchorTime } : null,
      targetPosition, bufferedAhead: observed?.buffered ? (currentRange ? currentRange[1] - observed.position : 0) : null,
      targetBuffered: targetPosition === null || !observed?.buffered ? null :
        observed.buffered.some(([start, end]) => start <= targetPosition && targetPosition < end) };
  }
  private setFailure(value: typeof this.failure, cause?: unknown): void {
    if (this.failure === value) return;
    this.failure = value;
    if (!this.diagnostic || this.signal.aborted) return;
    const details = { ...this.diagnostic, roomId: this.roomId, player: this.diagnosticState };
    if (value === null) debugEvent("watch", "player-recovered", details);
    else debugError("watch", value === retiredSource ? "source-unavailable" : "player-failed",
      cause ?? this.error, details);
  }
  private presented = false;
  // Embedded and original-page players report samples instead of local frame callbacks.
  private observedUsablePicture = false;
  get hasPresentedFrame(): boolean { return this.presented; }
  get waitingForPicture(): boolean {
    const video = this.video;
    const media = video ?? this.mediaState;
    if (!media) return true;
    const required = media.paused || media.ended ? HAVE_CURRENT_DATA : HAVE_FUTURE_DATA;
    return media.readyState < required || Boolean(video && video.videoWidth > 0 && !this.hasPresentedFrame);
  }
  get hasUsablePicture(): boolean {
    return !this.waitingForPicture && (!this.video || this.hasPresentedFrame);
  }
  get buffering(): boolean {
    return this.waitingForPicture && (this.hasPresentedFrame || this.observedUsablePicture);
  }
  presentFrame(): void {
    if (this.signal.aborted || this.presented) return;
    this.presented = true;
    if (this.diagnostic) debugEvent("watch", "first-presented-frame", { ...this.diagnostic, playerId: this.presentationKey, roomId: this.roomId });
    this.changed();
  }
  private lifetime = new AbortController();
  get signal(): AbortSignal { return this.lifetime.signal; }
  private timer: ReturnType<typeof setInterval>;
  private unlisten: () => void;
  private operations = Promise.resolve();
  private alignment: Promise<boolean> | null = null;
  private alignmentRequest: { force: boolean; explicit: boolean; seeked: boolean } | null = null;
  private publishPlayback: ((playback: WatchPlayback) => Promise<void>) | null = null;
  private lastPublished: WatchPlayback | null = null;
  private issuedSeek: { position: number; at: number } | null = null;
  private observedAt = 0;
  private ownerWaiting = false;
  private waitingSince: number | null = null;

  constructor(readonly roomId: string, readonly owner: boolean, readonly media: WatchMedia,
    private changed: () => void, private closed: () => void = () => {},
    private readonly diagnostic?: { activityId: string; sourceKind: "website" | "media"; route: WatchMode | "original-page" | "app-resource" }) {
    if (diagnostic) debugEvent("watch", "player-created", { ...diagnostic, playerId: this.presentationKey, roomId, owner });
    this.unlisten = media.listen(event => {
      if (event === "closed") { this.close(); this.closed(); return; }
      if (event === "volumechange") {
        void this.serialize(async () => {
          const state = await media.read();
          if (this.failure !== retiredSource) this.observe(state);
        }).catch(() => {});
        return;
      }
      if (event === "source-unavailable") { this.sourceUnavailable(); return; }
      // Distinguish a local stall from a change to the shared clock without polling the media.
      if (this.diagnostic && this.prepared) {
        if (event === "waiting" && this.waitingSince === null) {
          this.waitingSince = performance.now();
          debugEvent("watch", "buffer-wait", { activityId: this.diagnostic.activityId, player: this.diagnosticState });
        } else if (this.waitingSince !== null && (event === "playing" || event === "pause" || event === "ended" || event === "error")) {
          debugEvent("watch", "buffer-wait-ended", { activityId: this.diagnostic.activityId, event,
            durationMs: performance.now() - this.waitingSince, player: this.diagnosticState });
          this.waitingSince = null;
        }
      }
      if (event === "error") void this.mediaError();
      if (event === "playing") {
        if (this.stall && this.stall !== "waiting") this.stall = null;
        if (this.blockedReason === "autoplay") this.blockedReason = null;
        this.changed();
      }
      if (event === "blocked") {
        const video = this.video;
        if (video && !video.paused || !owner && this.playback?.paused) return;
        this.blockedReason ??= "autoplay"; this.changed();
      }
      if (["audiotracks", "waiting", "loadeddata", "pause", "ended"].includes(event)) this.changed();
      // A wait shorter than the time between two looks is still a stall.
      if (event === "waiting" && !owner && this.playback?.paused === false && this.stall === null)
        this.stall = "waiting";
      if (event === "loadedmetadata") void this.align(true);
      if (event === "visibility-resumed" && !owner) {
        this.alignedPlayback = null;
        void this.align(true);
      }
      if (!owner) {
        // Original webpages expose their own seek controls; Piik-owned video does not.
        if (event === "seeked" && this.presentation.kind === "external") void this.align(false, false, true);
        // Without a local video element, picture readiness comes from the player's latest sample.
        if (!this.video && (event === "emptied" || event === "waiting" || event === "playing" || event === "loadeddata"))
          void this.align();
        return;
      }
      if (event === "waiting") {
        if (this.ownerWaiting) return;
        this.ownerWaiting = true;
      } else if (event === "playing" || event === "pause" || event === "ended") this.ownerWaiting = false;
      if (["waiting", "play", "playing", "pause", "seeked", "ratechange", "ended"].includes(event))
        void this.publish(event === "playing").catch(() => {});
    });
    // A slow read must finish before periodic work can queue another alignment.
    this.timer = setInterval(() => { if (!this.alignment) void this.align(); }, 1000);
  }
  async ready(signal: AbortSignal = this.lifetime.signal): Promise<void> {
    await this.media.ready(signal);
    if (this.signal.aborted) throw new DOMException("Cancelled", "AbortError");
    if (!this.prepared) {
      this.readyAt = new Date().toISOString();
      if (this.diagnostic) debugEvent("watch", "media-ready", { ...this.diagnostic, playerId: this.presentationKey, roomId: this.roomId });
    }
    this.prepared = true;
    await this.align(true);
  }
  private async mediaError(): Promise<void> {
    if (this.signal.aborted) return;
    await this.media.read().then(() => this.failMedia(), error => this.failMedia(error));
  }
  failMedia(error?: unknown): void {
    if (this.signal.aborted || this.failure === retiredSource) return;
    const failure = mediaFailure(error);
    if (this.failure === failure) return;
    this.setFailure(failure, error ?? failure);
    this.changed();
  }
  sourceUnavailable(committedPause?: WatchMediaState): void {
    if (this.signal.aborted || (!committedPause && this.failure === retiredSource)) return;
    this.observedUsablePicture = false;
    const state = committedPause ?? this.localState;
    if (state) {
      const position = state.ended || this.ownerWaiting ? state.position : watchPosition({ ...state, anchorTime: this.observedAt }, performance.now());
      this.observe({ ...state, position: Math.min(position, state.duration ?? Infinity), paused: true, readyState: 0, buffered: [] });
    }
    this.setFailure(retiredSource, "watch_source_unavailable");
    this.changed();
    if (this.publishPlayback && state) void this.publish(true).catch(() => {});
  }
  private listening?: WatchListening;
  get localListening(): WatchListening | undefined {
    const surface = this.presentation;
    if (surface.kind === "video") return { volume: surface.element.volume, muted: (surface.audio ?? surface.element).muted };
    const state = this.localState;
    if (this.media.setListening && state?.volume !== undefined && state.muted !== undefined)
      return { volume: state.volume, muted: state.muted };
  }
  private pendingListening?: { change: Partial<WatchListening>; promise: Promise<void> };
  setListening(value: Partial<WatchListening>): Promise<void> {
    const surface = this.presentation;
    if (surface.kind === "video") {
      if (value.volume !== undefined) surface.element.volume = value.volume;
      if (value.muted !== undefined) (surface.audio ?? surface.element).muted = value.muted;
      return Promise.resolve();
    }
    if (!this.media.setListening) return Promise.resolve();
    if (this.pendingListening) {
      Object.assign(this.pendingListening.change, value);
      return this.pendingListening.promise;
    }
    const change = { ...value };
    const promise = this.serialize(async () => {
      this.pendingListening = undefined;
      await this.media.setListening!(change);
    });
    this.pendingListening = { change, promise };
    return promise;
  }
  inheritListening(previous?: WatchPlayer): void | Promise<void> {
    const settings = previous?.localListening ?? previous?.listening;
    if (!settings) return;
    const { volume, muted } = settings;
    const surface = this.presentation;
    if (surface.kind === "video") {
      surface.element.volume = volume;
      (surface.audio ?? surface.element).muted = muted;
    } else {
      this.listening = { volume, muted };
      if (this.media.setListening) return this.media.read().then(state => {
        if (state.volume !== undefined && state.muted !== undefined) return this.setListening({ volume, muted });
      });
    }
  }
  inheritClock(player: WatchPlayer): void { this.offset = player.offset; this.offsetSpan = player.offsetSpan; }
  async restorePlayback(playback: WatchPlayback): Promise<void> {
    if (this.offset === null) throw new Error("watch_clock_unavailable");
    const state = await this.media.read();
    if (playback.timeline !== (state.live ? "program" : "media")) throw new Error("watch_timeline_changed");
    const position = watchPosition(playback, performance.now() + this.offset);
    const target = state.live ? watchSeekPosition(position, state.live.seekable) : Math.min(position, state.duration ?? Infinity);
    await this.media.patch({ position: target, rate: playback.rate, paused: playback.paused });
  }
  private hintStartPosition(): void {
    if (!this.owner && !this.prepared && this.playback?.timeline === "media")
      this.media.setStartPosition?.(this.offset === null ? this.playback.position : watchPosition(this.playback, performance.now() + this.offset));
  }
  calibrate(serverTime: number, start: number, end = performance.now(), intent: WatchClockIntent = "join"): void {
    const offset = serverTime - (start + end) / 2, span = end - start;
    // Prefer the shorter round trip while the offset intervals overlap.
    const agrees = this.offset !== null && Math.abs(offset - this.offset) <= (span + this.offsetSpan) / 2;
    if (!agrees || span <= this.offsetSpan) { this.offset = offset; this.offsetSpan = span; }
    this.hintStartPosition();
    // Returning to an active page refreshes its clock without requesting a new seek.
    const realign = intent === "join" || !agrees;
    if (realign) this.alignedPlayback = null;
    void this.align(realign);
  }
  async sample(): Promise<WatchPlayback> {
    if (this.offset === null) throw new Error("watch_clock_unavailable");
    const start = performance.now(), observed = this.failure === retiredSource && this.localState
      ? this.localState : await this.media.read().catch(error => {
        this.failMedia(error);
        throw error;
      });
    const end = performance.now();
    const state = this.failure === retiredSource && this.localState ? this.localState : observed;
    if (this.signal.aborted) throw new Error("watch_retired");
    this.observe(state);
    return { timeline: state.live ? "program" : "media", position: state.position, paused: state.paused || this.ownerWaiting || state.ended, rate: state.rate, anchorTime: Math.round((start + end) / 2 + this.offset) };
  }
  private observe(state: WatchMediaState, now = performance.now()): void {
    if (this.signal.aborted) return;
    const previous = this.localState;
    const changed = !previous
      || Object.entries(state).some(([key, value]) => key !== "buffered" && previous[key as keyof WatchMediaState] !== value)
      || state.buffered?.length !== previous.buffered?.length
      || !!state.buffered?.some(([start, end], index) => start !== previous.buffered?.[index][0] || end !== previous.buffered?.[index][1]);
    this.observedAt = now;
    if (!changed) return;
    this.localState = state;
    if (!this.video && this.hasUsablePicture) this.observedUsablePicture = true;
    for (const listener of this.mediaListeners) listener();
    // The room also shows picture readiness. Timeline and buffer updates belong to the player.
    if (!previous || previous.readyState !== state.readyState || previous.paused !== state.paused || previous.ended !== state.ended)
      this.changed();
  }
  update(playback: WatchPlayback): void {
    const changed = !this.playback || Object.entries(playback).some(([key, value]) => this.playback![key as keyof WatchPlayback] !== value);
    if (!changed) return;
    if (this.diagnostic && this.playback && this.playback.paused !== playback.paused)
      debugEvent("watch", "room-clock-changed", { activityId: this.diagnostic.activityId, playerId: this.presentationKey,
        owner: this.owner, paused: playback.paused, position: playback.position, anchorTime: playback.anchorTime });
    this.playback = playback;
    this.hintStartPosition();
    if (!this.owner && playback.paused && this.blockedReason === "autoplay") {
      this.blockedReason = null; this.changed();
    }
    if (!this.owner) void this.align(true);
  }
  private releaseRegistration?: () => void;
  activate(publish: ((playback: WatchPlayback) => Promise<void>) | null, release?: () => void): void {
    this.releaseRegistration?.();
    this.releaseRegistration = release;
    this.publishPlayback = publish;
  }
  publish(force = false): Promise<void> {
    return this.serialize(async () => {
      const send = this.publishPlayback;
      if (!send) return;
      const playback = await this.sample();
      if (this.signal.aborted) return;
      const previous = this.lastPublished;
      if (!force && previous && previous.position === playback.position && previous.paused === playback.paused && previous.rate === playback.rate) return;
      try {
        await send(playback);
      } catch (error) {
        if (!this.signal.aborted && !this.updateFailed) {
          this.updateFailed = true;
          if (this.diagnostic) debugError("watch", "update-failed", error,
            { ...this.diagnostic, roomId: this.roomId, playback, player: this.diagnosticState });
          this.changed();
        }
        throw error;
      }
      this.lastPublished = playback;
      if (!this.signal.aborted && this.updateFailed) {
        this.updateFailed = false;
        if (this.diagnostic) debugEvent("watch", "update-recovered",
          { ...this.diagnostic, roomId: this.roomId, player: this.diagnosticState });
        this.changed();
      }
    });
  }
  private align(force = false, explicit = false, seeked = false): Promise<boolean> {
    // Viewers can align from metadata; creators still prove readiness before publication.
    if (this.signal.aborted || this.failure === retiredSource || this.owner && !this.prepared || !this.owner && (!this.playback || this.offset === null)) return Promise.resolve(false);
    this.alignmentRequest = {
      force: force || this.alignmentRequest?.force || false,
      explicit: explicit || this.alignmentRequest?.explicit || false,
      seeked: seeked || this.alignmentRequest?.seeked || false,
    };
    if (this.alignment) return this.alignment;
    let aligned = true;
    const operation = this.serialize(async () => {
      while (this.alignmentRequest && !this.signal.aborted) {
        const requested = this.alignmentRequest;
        this.alignmentRequest = null;
        try { aligned = await this.alignCurrent(requested.force, requested.explicit, requested.seeked); }
        catch (error) { this.failMedia(error); aligned = false; }
      }
    }).then(() => aligned);
    this.alignment = operation;
    void operation.finally(() => {
      if (this.alignment !== operation) return;
      this.alignment = null;
      const requested = this.alignmentRequest;
      if (requested) void this.align(requested.force, requested.explicit, requested.seeked);
    });
    return operation;
  }
  private async alignCurrent(force: boolean, explicit: boolean, seeked: boolean): Promise<boolean> {
    const readStart = performance.now();
    const state = await this.media.read(), now = performance.now();
    if (this.failure === retiredSource) return false;
    // A host command or original-page seek received during this read owns the next alignment.
    if (!force && (this.alignmentRequest?.force || this.alignmentRequest?.seeked)) return false;
    const previous = this.localState, ready = state.readyState >= HAVE_FUTURE_DATA;
    const driftTolerance = this.media.seekTolerance ?? DRIFT_TOLERANCE_SECONDS;
    const issued = this.issuedSeek;
    // Page IPC can report seek completion after playback has already advanced.
    const completedOwnSeek = issued !== null && state.position >= issued.position - driftTolerance
      && state.position <= issued.position + (state.paused ? 0 : Math.max(0, now - issued.at) / 1000 * state.rate) + driftTolerance;
    if (seeked) this.issuedSeek = null;
    const localSeek = seeked && !completedOwnSeek;
    const bothPaused = previous?.paused && state.paused;
    const movedLocally = this.media.seekEvents === false && previous && (bothPaused ? state.position !== previous.position
      : ready && Math.abs(state.position - watchPosition({ ...previous, anchorTime: this.observedAt }, now)) > driftTolerance);
    this.observe(state, now);
    if (this.owner) {
      if (movedLocally) void this.publish(true).catch(() => {});
      return true;
    }

    if (this.signal.aborted || state.readyState < 1 || !this.playback || this.offset === null) return false;
    const playback = this.playback;
    if (playback.timeline !== (state.live ? "program" : "media")) throw new Error("watch_timeline_changed");
    const clock = now + this.offset;
    const end = playback.timeline === "program" ? Infinity : state.duration ?? Infinity;
    const target = Math.min(watchPosition(playback, clock), end);
    const patch: WatchMediaPatch = {};
    if (!explicit && this.media.playbackAvailable?.() === false) return false;
    force = explicit || force && this.alignedPlayback !== playback;
    const buffered = state.buffered?.some(([start, end]) => start <= target && target < end);
    // A paused anchor identifies a fixed position, including one keyboard seek step.
    const periodicTolerance = playback.paused ? driftTolerance : Math.max(driftTolerance, PLAYING_DRIFT_TOLERANCE_SECONDS);
    const prior = this.alignedPlayback;
    const seekTolerance = this.media.seekTolerance ?? FORCED_SEEK_TOLERANCE_SECONDS;
    const commandTolerance = playback.paused ? 0 : seekTolerance;
    // Compare at the new anchor, before transit. Only two stationary samples are exact.
    const seekChanged = force && prior && Math.abs(Math.min(watchPosition(prior, playback.anchorTime), end)
      - Math.min(playback.position, end)) > (prior.paused ? commandTolerance : seekTolerance);
    const runningRefresh = prior && !prior.paused && !playback.paused && prior.rate === playback.rate;
    // A continuous clock can pause and resume as the host buffers. Apply those controls
    // without abandoning the viewer's in-flight segment to chase each new position.
    // The final position sits just outside the last half-open buffer range.
    const atEnd = playback.paused && target === end;
    const positionCommand = force && (explicit || !prior || seekChanged || atEnd ||
      !runningRefresh && (buffered || state.buffered === null));
    const tolerance = positionCommand ? commandTolerance : periodicTolerance;
    // A running page can sample anywhere between sending the read and receiving its reply.
    const earliestTarget = state.paused ? target : Math.min(watchPosition(playback, readStart + this.offset), end);
    const behind = state.position < earliestTarget - tolerance;
    const displaced = behind || state.position > target + tolerance;
    const resumed = this.stall === "waiting" && ready;
    if (playback.paused) this.stall = null;
    else if (this.stall && this.stall !== "waiting") {
      // The seek owns its wait until playback resumes or a ready sample shows it landed.
      if (ready && (Math.abs(state.position - this.stall.position) <= tolerance ||
        previous && state.position > previous.position)) this.stall = null;
    } else this.stall = ready ? null : "waiting";
    const pauseChanged = force && prior && prior.paused !== playback.paused;
    if (!displaced && this.blockedReason === "local-seek") {
      this.blockedReason = null; this.changed();
    }
    // An iframe can report a shared seek one observation after dispatch.
    if (!positionCommand && displaced && (localSeek || !resumed && movedLocally && (bothPaused || previous.readyState >= HAVE_FUTURE_DATA))) {
      this.blockedReason = "local-seek"; this.changed();
    }
    const followPosition = explicit || this.blockedReason !== "local-seek";
    const rejoin = resumed && displaced && !playback.paused && (buffered || state.buffered === null);
    // A viewer can keep playing behind the host without ever buffering the moving target.
    const offerResync = !positionCommand && !rejoin && !buffered &&
      (state.buffered === null || playback.paused ? displaced : behind);
    if (this.displacedWithoutRange !== offerResync) {
      this.displacedWithoutRange = offerResync;
      this.changed();
    }
    if (state.live && (displaced || seekChanged) && !buffered && !state.live.seekable.some(([start, end]) => start <= target && target <= end)) {
      await this.apply({ paused: true });
      this.error = "watch_live_position_unavailable"; this.changed();
      return false;
    }
    if (this.error === "watch_live_position_unavailable") { this.error = null; this.changed(); }
    // Automatic correction stays inside known buffered data, including when resuming from a wait.
    if (seekChanged || followPosition && displaced && (positionCommand || rejoin || ready && buffered)) patch.position = target;
    if (playback.paused && (!state.paused || pauseChanged)) patch.paused = true;
    const needsRate = state.rate !== playback.rate || force && prior && prior.rate !== playback.rate;
    const rates = this.media.playbackRates?.();
    if (needsRate && (rates ? !rates.includes(playback.rate) : this.failure === playback.rate)) {
      if (this.failure === null) { this.setFailure(playback.rate, "watch_media_unsupported"); this.changed(); }
      if ((force || playback.paused) && Object.keys(patch).length) await this.apply(patch);
      return false;
    }
    if (typeof this.failure === "number") { this.setFailure(null); this.changed(); }
    if (needsRate) patch.rate = playback.rate;
    if (!playback.paused && (state.paused || pauseChanged) && !this.blocked && !state.ended) patch.paused = false;
    // Rejoining while this patch is pending invalidates its clock alignment.
    this.alignedPlayback = playback;
    if (rejoin && patch.position !== undefined) this.stall = { position: patch.position };
    if (Object.keys(patch).length) await this.apply(patch);
    if (this.error && this.error !== "watch_update_failed") {
      this.alignedPlayback = null;
      return false;
    }
    return true;
  }
  /** Called within the player's serialized turn; explicit failures reject. */
  async editPlayback(patch: WatchMediaPatch): Promise<void> {
    const playback = watchPlaybackSchema.parse({ ...await this.sample(), ...patch });
    if (playback.rate > MAX_WATCH_RATE) throw new Error("invalid_watch_playback");
    const ranges = this.localState?.live?.seekable;
    await this.media.patch(patch.position !== undefined && ranges
      ? { ...patch, position: watchSeekPosition(patch.position, ranges) } : patch);
  }
  private async apply(patch: WatchMediaPatch): Promise<void> {
    try {
      if (patch.position !== undefined && this.presentation.kind === "external" && this.media.seekEvents !== false)
        this.issuedSeek = { position: patch.position, at: performance.now() };
      await this.media.patch(patch);
      if (this.error === "watch_live_position_unavailable" && patch.position !== undefined) this.error = null;
      if (this.media.seekEvents === false && Object.keys(patch).length) this.observe(await this.media.read());
    } catch (error) {
      if (!this.signal.aborted) {
        if (error instanceof Error && (error.name === "NotAllowedError" || error.message === "watch_autoplay_blocked")) {
          if (this.owner || !this.playback?.paused) this.blockedReason ??= "autoplay";
        }
        else if (!this.owner && patch.rate !== undefined && error instanceof Error &&
          (error.name === "NotSupportedError" || error.message === "invalid_watch_playback")) {
          // A media element rejects an unsupported rate; an App page refuses it in its patch reply.
          if (this.failure === null) this.setFailure(patch.rate, error);
        } else { this.failMedia(error); return; }
      }
    }
    if (!this.signal.aborted) this.changed();
  }
  patch(value: WatchMediaPatch): Promise<void> { return this.serialize(() => this.apply(value)); }
  play(): Promise<void> { return this.patch({ paused: false }); }
  /** Plays as soon as the media may. An embed takes no command before its stage shows it and lets it play. */
  start(): void {
    const play = () => { void this.play().catch(() => {}); };
    if (this.media.playbackAvailable?.() !== false) { play(); return; }
    const stop = this.media.listen(event => {
      if (event !== "visibility-resumed") return;
      stop();
      play();
    });
    this.signal.addEventListener("abort", stop, { once: true });
  }
  async resume(): Promise<void> {
    if (!await this.align(true, true)) return;
    if (this.blockedReason === "local-seek" || this.playback?.paused && !this.owner) {
      this.blockedReason = null; this.changed();
    }
    if (this.owner || !this.playback?.paused) await this.play();
  }
  serialize(operation: () => Promise<void>): Promise<void> {
    const result = this.operations.then(() => { if (!this.signal.aborted) return operation(); });
    this.operations = result.catch(() => {});
    return result;
  }
  close(): void {
    if (this.signal.aborted) return;
    this.alignmentRequest = null;
    this.lifetime.abort();
    if (this.diagnostic) debugEvent("watch", "player-retired",
      { ...this.diagnostic, roomId: this.roomId, player: this.diagnosticState });
    this.activate(null);
    clearInterval(this.timer);
    this.unlisten();
    this.media.close();
  }
}
