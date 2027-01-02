import { debugError, debugEvent } from "../lib/debug";
import { MAX_WATCH_RATE } from "../../shared/core-limits";
import { watchPlaybackSchema, type WatchByteSource, type WatchPlayback, type WatchMode } from "./protocol";
import { watchTimeRanges, watchSeekPosition, type WatchListening, type WatchMedia, type WatchMediaPatch, type WatchMediaState } from "./watch-media";

const mediaFailure = (error?: unknown): string => error instanceof Error && error.message ? error.message : "watch_media_failed";
const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
const ALIGNMENT_INTERVAL_MS = 1000;
const DRIFT_TOLERANCE_SECONDS = 0.35;
// A short reload after a seek can consume the drift that the seek would correct.
// https://github.com/VideoTogether/VideoTogether/blob/3c61f12/source/extension/vt.js#L3488-L3497
const PLAYING_DRIFT_TOLERANCE_SECONDS = 1;
export const WATCH_SEEK_STEP = 0.1;
const FORCED_SEEK_TOLERANCE_SECONDS = 0.12;
/** Preferred playback time in reserve for automatic catch-up. */
const MOVE_RESERVE_SECONDS = 8;
/** Continuous media time ahead of the viewer. */
const reserveOf = ({ buffered, position }: WatchMediaState): number =>
  Math.max(0, (buffered?.findLast(([start]) => start <= position)?.[1] ?? position) - position);

interface ResumedBuffer { arrived: number; reserve: number; starting: boolean }

/** A seek inside the current range can spend the existing buffer. A distant seek
 *  after a stall needs evidence of continued delivery beyond the first segment. */
function canCatchUp(state: WatchMediaState, previous: WatchMediaState | null, wait: ResumedBuffer | null,
  target: number, buffered: boolean, reserve: number, required: number): boolean {
  const held = state.position + reserve;
  if (buffered && held - target >= Math.min(reserve, required)) return true;
  if (!wait) return reserve >= required;
  if (buffered && target < held) return reserve - wait.arrived >= required;
  if (!previous || state.position < previous.position || reserve - wait.reserve < required) return false;
  const prior = reserveOf(previous);
  return prior >= required && held > previous.position + prior;
}
const retiredSource = Symbol("selected source retired");
const EXTERNAL_PRESENTATION = Object.freeze({ kind: "external" as const });
export type WatchClockIntent = "join" | "refresh";
type PublishPlayback = (playback: WatchPlayback) => Promise<void | "skipped">;

// A manual pause can clear a buffering hint without moving the room's clock.
function samePlayback(a: WatchPlayback, b: WatchPlayback): boolean {
  return a.timeline === b.timeline && a.position === b.position && a.paused === b.paused
    && a.rate === b.rate && !!a.buffering === !!b.buffering;
}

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
  private behindWithoutReserve = false;
  /** On resuming, separate the full reserve from the part that arrived during the wait.
      A move to an already buffered position owns its own wait. */
  private stall: "starting" | "waiting" | ResumedBuffer | { position: number } | null = null;
  private get landing(): { position: number } | null {
    return this.stall && typeof this.stall !== "string" && "position" in this.stall ? this.stall : null;
  }
  get resyncAvailable(): boolean {
    return this.behindWithoutReserve && !this.error && !this.blocked && !this.waitingForPicture &&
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
  get diagnosticClock() {
    return this.offset === null ? {} : {
      estimatedServerTime: Math.round(performance.now() + this.offset), clockRoundTripMs: this.offsetSpan,
    };
  }
  get diagnosticState() {
    const observed = this.localState, requested = this.playback, now = performance.now();
    const targetPosition = requested && this.offset !== null ? Math.min(watchPosition(requested, now + this.offset),
      requested.timeline === "program" ? Infinity : observed?.duration ?? Infinity) : null;
    // A wait can start and end between observations. Sample the element without asking the App for another read.
    const video = this.video, position = video?.currentTime ?? observed?.position;
    const buffered = video ? watchTimeRanges(video.buffered) : observed?.buffered;
    const currentRange = position === undefined ? null : buffered?.find(([start, end]) => start <= position && position < end);
    // Only the mapped observation has program times. The element uses local media seconds.
    const targetRanges = requested?.timeline === "program" ? observed?.live && observed.buffered : buffered;
    return { route: this.diagnostic?.route, surface: this.presentation.kind,
      playerId: this.presentationKey, owner: this.owner,
      phase: this.signal.aborted ? "retired" : this.error ? "failed" : this.prepared ? "ready" : "preparing",
      startedAt: this.startedAt, readyAt: this.readyAt, presentedFrame: this.presented,
      readyState: video?.readyState ?? observed?.readyState ?? null, seeking: video?.seeking ?? null,
      error: this.error, blockedReason: this.blockedReason, updateFailed: this.updateFailed,
      sourceUnavailable: this.failure === retiredSource, buffering: this.buffering, ownerWaiting: this.ownerWaiting,
      stopRequested: this.stopRequested,
      observed: observed ? { timeline: observed.live ? "program" : "media", position: observed.position,
        paused: observed.paused, rate: observed.rate, ended: observed.ended, duration: observed.duration,
        readyState: observed.readyState, ageMs: Math.max(0, now - this.observedAt) } : null,
      requested: requested ? { timeline: requested.timeline, position: requested.position, paused: requested.paused,
        buffering: !!requested.buffering, rate: requested.rate, anchorTime: requested.anchorTime } : null,
      targetPosition, bufferedAhead: buffered && position !== undefined ? (currentRange ? currentRange[1] - position : 0) : null,
      targetBuffered: targetPosition === null || !targetRanges ? null :
        targetRanges.some(([start, end]) => start <= targetPosition && targetPosition < end) };
  }
  /** The failure is only a read the player did not answer. The next answered read disproves it. */
  private readFailed = false;
  private setFailure(value: typeof this.failure, cause?: unknown): void {
    if (this.failure === value) return;
    this.failure = value;
    this.readFailed = false;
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
  /** A video with an end stands at it, by its own playback or by the room's position. Live media has no such end. */
  get ended(): boolean {
    const state = this.localState;
    if (!state || state.live) return false;
    return (this.video ?? state).ended || !!this.playback?.paused && state.duration !== null
      && this.playback.position >= state.duration - (this.media.seekTolerance ?? DRIFT_TOLERANCE_SECONDS);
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
  // The same activity can acquire a publisher while a local edit is sampling.
  private admission = this.lifetime.signal;
  get signal(): AbortSignal { return this.lifetime.signal; }
  private timer?: ReturnType<typeof setInterval>;
  private unlisten: () => void;
  private operations = Promise.resolve();
  private alignment: Promise<boolean> | null = null;
  private alignmentRequest: { force: boolean; explicit: boolean; seeked: boolean } | null = null;
  private publishPlayback: PublishPlayback | null = null;
  private lastPublished: WatchPlayback | null = null;
  private issuedSeek: { position: number; at: number } | null = null;
  private observedAt = 0;
  private ownerWaiting = false;
  private waitingSince: number | null = null;
  private startsWhenShown = false;

  constructor(readonly roomId: string, readonly owner: boolean, readonly media: WatchMedia,
    private changed: () => void, private closed: () => void = () => {},
    private diagnostic?: { activityId: string; sourceKind: "website" | "media"; route: WatchMode | "original-page" | "app-resource" }) {
    if (diagnostic) debugEvent("watch", "player-created", { ...diagnostic, playerId: this.presentationKey, roomId, owner });
    this.unlisten = media.listen(event => {
      if (event === "closed") { this.close(); this.closed(); return; }
      if (event === "volumechange") {
        if (this.video) { this.reportListening(); return; }
        void this.serialize(async () => {
          const state = await media.read();
          if (this.failure === retiredSource) return;
          this.observe(state);
          this.reportListening();
        }).catch(() => {});
        return;
      }
      if (event === "source-unavailable") { this.sourceUnavailable(); return; }
      const wasWaiting = this.ownerWaiting;
      if (owner) {
        if (event === "waiting") this.ownerWaiting = true;
        else if (event === "playing" || event === "pause" || event === "ended" || event === "error") this.ownerWaiting = false;
      }
      // Distinguish a local stall from a change to the shared clock without polling the media.
      if (this.prepared) this.recordWait(event);
      if (event === "error") void this.mediaError();
      if (event === "playing") {
        if (this.landing) this.stall = null;
        if (this.blockedReason === "autoplay") this.blockedReason = null;
        this.changed();
      }
      if (event === "blocked") {
        const video = this.video;
        if (video && !video.paused || !owner && this.playback?.paused) return;
        this.blockedReason ??= "autoplay"; this.changed();
      }
      if (["tracks", "waiting", "loadeddata", "pause", "ended"].includes(event)) this.changed();
      // A wait shorter than the time between two looks is still a stall.
      if (event === "waiting" && !owner && this.playback?.paused === false && !this.landing && this.stall !== "starting")
        this.stall = "waiting";
      if (event === "loadedmetadata") void this.align(true);
      if (event === "visibility-resumed") {
        if (!owner) {
          this.alignedPlayback = null;
          void this.align(true);
        }
        if (this.startsWhenShown) {
          this.startsWhenShown = false;
          // Alignment already starts an unblocked viewer at the current room position.
          if (owner || this.blocked) void this.start();
        }
      }
      if (!owner) {
        // Original webpages expose their own seek controls; Piik-owned video does not.
        if (event === "seeked" && this.presentation.kind === "external") void this.align(false, false, true);
        // Without a local video element, picture readiness comes from the player's latest sample.
        if (typeof this.stall === "string" && event === "playing"
          || !this.video && (event === "emptied" || event === "waiting" || event === "playing" || event === "loadeddata"))
          void this.align();
        return;
      }
      // A buffered element seek can emit waiting while it decodes the new frame.
      // Let seeked report a real shortage, or playing publish the running position.
      const video = this.video;
      if (event === "waiting" && (wasWaiting || video?.seeking &&
        watchTimeRanges(video.buffered).some(([start, end]) => start <= video.currentTime && video.currentTime < end))) return;
      if (event === "seeked" && this.ownerWaiting && video && !video.paused && !video.ended && video.readyState >= HAVE_FUTURE_DATA) return;
      if (["waiting", "play", "playing", "pause", "seeked", "ratechange", "ended"].includes(event))
        void this.queuePublication(event === "playing" ? "refresh" : event === "waiting" ? "waiting" : "change").catch(() => {});
    });
    // A slow read must finish before periodic work can queue another alignment.
    this.timer = setInterval(() => { if (!this.alignment) void this.align(); }, ALIGNMENT_INTERVAL_MS);
  }
  private recordWait(event: string, continued = false): void {
    if (!this.diagnostic) return;
    if (event === "waiting" && this.waitingSince === null) {
      this.waitingSince = performance.now();
      debugEvent("watch", "buffer-wait", { activityId: this.diagnostic.activityId, continued,
        ...this.diagnosticClock, player: this.diagnosticState });
    } else if (this.waitingSince !== null && ["playing", "pause", "ended", "error", "source-unavailable", "readmission"].includes(event)) {
      debugEvent("watch", "buffer-wait-ended", { activityId: this.diagnostic.activityId, event,
        durationMs: performance.now() - this.waitingSince, ...this.diagnosticClock, player: this.diagnosticState });
      this.waitingSince = null;
    }
  }
  async ready(signal: AbortSignal = this.lifetime.signal): Promise<void> {
    try { await this.media.ready(signal); }
    catch (error) {
      // A failed HTML video load disposes its media. Keep the viewer's error and leave action.
      if (!this.owner && this.video) this.stopObserving();
      throw error;
    }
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
  failMedia(error?: unknown, reading = false): void {
    if (this.signal.aborted || this.failure === retiredSource) return;
    // A late read says less than a failure the player itself reported.
    if (reading && typeof this.failure === "string" && !this.readFailed) return;
    const failure = mediaFailure(error);
    if (this.failure === failure) { this.readFailed = reading; return; }
    this.setFailure(failure, error ?? failure);
    this.readFailed = reading;
    this.changed();
    if (this.publishPlayback) void this.queuePublication("failed").catch(() => {});
  }
  private async readMedia(): Promise<WatchMediaState> {
    const state = await this.media.read();
    if (this.readFailed) { this.setFailure(null); this.changed(); }
    return state;
  }
  sourceUnavailable(committedPause?: WatchMediaState): void {
    if (this.signal.aborted || (!committedPause && this.failure === retiredSource)) return;
    this.observedUsablePicture = false;
    const state = committedPause ?? this.localState;
    if (state) {
      const position = state.ended || this.ownerWaiting ? state.position : watchPosition({ ...state, anchorTime: this.observedAt }, performance.now());
      this.observe({ ...state, position: Math.min(position, state.duration ?? Infinity), paused: true, readyState: 0, buffered: [] });
    }
    this.ownerWaiting = false;
    this.recordWait("source-unavailable");
    this.setFailure(retiredSource, "watch_source_unavailable");
    this.changed();
    if (this.publishPlayback && state) void this.publish().catch(() => {});
  }
  /** Hears each change of this player's sound, from the page's control or the browser's or webpage's own. */
  onListening?: (value: WatchListening) => void;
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
  /** Starts at a sound the person set before. A webpage that reports no sound of its own cannot take one. */
  async startListening(value: WatchListening): Promise<void> {
    if (this.video || this.media.setListening && (await this.media.read()).volume !== undefined) await this.setListening(value);
  }
  reportListening(): void {
    const value = this.localListening;
    if (value) this.onListening?.(value);
  }
  inheritClock(player: WatchPlayer): void { this.offset = player.offset; this.offsetSpan = player.offsetSpan; }
  async restorePlayback(playback: WatchPlayback, paused: boolean): Promise<void> {
    if (this.offset === null) throw new Error("watch_clock_unavailable");
    const state = await this.media.read();
    if (playback.timeline !== (state.live ? "program" : "media")) throw new Error("watch_timeline_changed");
    const position = watchPosition(playback, performance.now() + this.offset);
    const target = state.live ? watchSeekPosition(position, state.live.seekable) : Math.min(position, state.duration ?? Infinity);
    await this.media.patch({ position: target, rate: playback.rate, paused });
  }
  /** A replacement can use the current clock to select a segment without starting playback. */
  hintStartPosition(media = this.media, playback = this.playback): void {
    if (media === this.media && (this.owner || this.prepared)) return;
    if (playback?.timeline !== "media") return;
    const offset = this.offset;
    media.setStartPosition?.(() => offset === null ? playback.position : watchPosition(playback, performance.now() + offset));
  }
  calibrate(serverTime: number, start: number, end = performance.now(), intent: WatchClockIntent = "join"): void {
    const offset = serverTime - (start + end) / 2, span = end - start;
    // Prefer the shorter round trip while the offset intervals overlap.
    const agrees = this.offset !== null && Math.abs(offset - this.offset) <= (span + this.offsetSpan) / 2;
    if (!agrees || span <= this.offsetSpan) { this.offset = offset; this.offsetSpan = span; }
    this.hintStartPosition();
    // A retained viewer on the same clock still needs its usual buffer reserve to catch up.
    const retained = this.playback !== null && this.alignedPlayback === this.playback &&
      !this.playback.paused && this.localState?.buffered != null;
    const realign = !agrees || intent === "join" && !retained;
    if (realign) this.alignedPlayback = null;
    void this.align(realign);
  }
  async sample(): Promise<WatchPlayback> {
    if (this.offset === null) throw new Error("watch_clock_unavailable");
    const admission = this.admission;
    const start = performance.now(), observed = this.failure === retiredSource && this.localState
      ? this.localState : await this.readMedia().catch(error => {
        if (!admission.aborted && admission === this.admission) this.failMedia(error, true);
        throw error;
      });
    const end = performance.now();
    const state = this.failure === retiredSource && this.localState ? this.localState : observed;
    if (this.signal.aborted) throw new Error("watch_retired");
    if (admission.aborted || admission !== this.admission) throw new DOMException("Cancelled", "AbortError");
    this.observe(state);
    const buffering = this.ownerWaiting && !state.paused && !state.ended;
    return { timeline: state.live ? "program" : "media", position: state.position, paused: state.paused || buffering || state.ended,
      ...(buffering && { buffering }), rate: state.rate, anchorTime: Math.round((start + end) / 2 + this.offset) };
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
  update(playback: WatchPlayback, preparing?: WatchMedia): void {
    if (this.playback && this.playback.anchorTime === playback.anchorTime && samePlayback(this.playback, playback)) return;
    if (this.diagnostic)
      debugEvent("watch", "room-clock-changed", { activityId: this.diagnostic.activityId, playerId: this.presentationKey,
        owner: this.owner, ...this.diagnosticClock, timeline: playback.timeline, rate: playback.rate,
        paused: playback.paused, buffering: !!playback.buffering, position: playback.position, anchorTime: playback.anchorTime });
    this.playback = playback;
    this.hintStartPosition();
    // A replacement needs the new segment hint, but cannot play until the stage switches to it.
    if (preparing && preparing !== this.media) this.hintStartPosition(preparing);
    if (!this.owner && playback.paused && this.blockedReason === "autoplay") {
      this.blockedReason = null; this.changed();
    }
    if (!this.owner) void this.align(true);
  }
  private releaseRegistration?: () => void;
  retainForReadmission(activityId: string, signal: AbortSignal): void {
    this.activate(null);
    this.admission = signal;
    const waiting = this.waitingSince !== null;
    if (waiting) this.recordWait("readmission");
    // The same element can have future data while its playing event is still queued.
    if (this.video?.paused || this.video?.ended) this.ownerWaiting = false;
    this.playback = null;
    this.lastPublished = null;
    this.updateFailed = false;
    this.renamed(activityId);
    if (waiting) this.recordWait("waiting", true);
  }
  /** The same player shows its activity under another ID. */
  renamed(activityId: string): void {
    if (!this.diagnostic) return;
    debugEvent("watch", "player-retained", { playerId: this.presentationKey, previousActivityId: this.diagnostic.activityId, activityId });
    this.diagnostic = { ...this.diagnostic, activityId };
  }
  activate(publish: PublishPlayback | null, release?: () => void): void {
    this.releaseRegistration?.();
    this.releaseRegistration = release;
    this.publishPlayback = publish;
  }
  publish(): Promise<void> {
    return this.queuePublication("refresh");
  }
  private queuePublication(reason: "change" | "refresh" | "waiting" | "failed"): Promise<void> {
    // A retained player can have a different publisher when this turn starts.
    const send = this.publishPlayback;
    return this.serialize(async () => {
      if (!send || this.publishPlayback !== send || reason === "waiting" && !this.ownerWaiting) return;
      // A previous wait may still be awaiting acknowledgement when the video fails.
      // Clear its hint in publication order without reading the failed player again.
      let playback: WatchPlayback;
      if (reason === "failed") {
        if (!this.lastPublished?.buffering) return;
        playback = { ...this.lastPublished };
        delete playback.buffering;
      } else playback = await this.sample();
      // A wait can end while reading the player. Its successor owns the next anchor.
      if (this.publishPlayback !== send || reason === "waiting" && !this.ownerWaiting) return;
      const previous = this.lastPublished;
      if (reason !== "refresh" && previous && samePlayback(previous, playback)) return;
      const ownerWaiting = this.ownerWaiting;
      try {
        if (await send(playback) === "skipped" || this.publishPlayback !== send) return;
      } catch (error) {
        if (this.publishPlayback === send && !this.updateFailed) {
          this.updateFailed = true;
          if (this.diagnostic) debugError("watch", "update-failed", error,
            { ...this.diagnostic, roomId: this.roomId, playback, player: this.diagnosticState });
          this.changed();
        }
        throw error;
      }
      this.lastPublished = playback;
      if (this.diagnostic) debugEvent("watch", "clock-acknowledged", { activityId: this.diagnostic.activityId,
        playerId: this.presentationKey, ...this.diagnosticClock, playback, ownerWaiting });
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
    if (this.timer === undefined || this.signal.aborted || this.failure === retiredSource || this.owner && !this.prepared || !this.owner && (!this.playback || this.offset === null)) return Promise.resolve(false);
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
    const state = await this.readMedia().catch((error: unknown) => { this.failMedia(error, true); }), now = performance.now();
    if (!state || this.failure === retiredSource) return false;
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
      if (movedLocally) void this.publish().catch(() => {});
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
    const buffered = state.buffered && state.buffered.some(([start, end]) => start <= target && target < end);
    const applyAlignment = (change: WatchMediaPatch) => {
      if (this.diagnostic) debugEvent("watch", "alignment-requested", { activityId: this.diagnostic.activityId,
        playerId: this.presentationKey, ...this.diagnosticClock, playback, patch: change, explicit,
        observedPosition: state.position, readyState: state.readyState, targetBuffered: buffered ?? null });
      return this.apply(change);
    };
    // A paused anchor identifies a fixed position, including one keyboard seek step.
    const periodicTolerance = playback.paused ? driftTolerance : Math.max(driftTolerance, PLAYING_DRIFT_TOLERANCE_SECONDS);
    const prior = this.alignedPlayback;
    const seekTolerance = this.media.seekTolerance ?? FORCED_SEEK_TOLERANCE_SECONDS;
    // Joining again with a picture that runs is no command: a fraction of a second is not worth a stop.
    const commandTolerance = playback.paused ? 0 : !prior && !explicit && ready && !state.paused ? periodicTolerance : seekTolerance;
    // Compare at the new anchor, before transit. Only two stationary samples are exact.
    const shift = force && prior ? Math.abs(Math.min(watchPosition(prior, playback.anchorTime), end)
      - Math.min(playback.position, end)) : 0;
    const seekChanged = shift > (prior?.paused ? commandTolerance : seekTolerance);
    const runningRefresh = prior && !prior.paused && !playback.paused && prior.rate === playback.rate;
    // A continuous clock can pause and resume as the host buffers. Apply those controls
    // without abandoning the viewer's in-flight segment to chase each new position.
    // The final position sits just outside the last half-open buffer range.
    const atEnd = playback.paused && target === end;
    const positionCommand = force && (explicit || !prior || seekChanged || atEnd ||
      !runningRefresh && (buffered || state.buffered === null));
    const reserve = reserveOf(state);
    // A running clock that moved a whole slider step can be the owner's adjustment.
    // Compare at the room clock's millisecond precision and keep the usual reserve checks.
    const sliderStep = runningRefresh && Math.round(shift * 1000) >= WATCH_SEEK_STEP * 1000;
    const resumed = typeof this.stall === "string" && ready;
    if (playback.paused) this.stall = null;
    else if (this.landing) {
      // The seek owns its wait until playback resumes or a ready sample shows it landed.
      if (ready && (Math.abs(state.position - this.landing.position) <= periodicTolerance ||
        previous && state.position > previous.position)) this.stall = null;
    } else if (!ready) {
      if (this.stall !== "starting" || positionCommand || sliderStep) this.stall = "waiting";
    } else if (resumed) this.stall = state.buffered && {
      starting: this.stall === "starting", arrived: Math.max(0, reserve - (previous ? reserveOf(previous) : 0)), reserve,
    };
    // Apart from the sharer's own seeks, a viewer is moved only while they hold enough to play on: once after each wait,
    // for whatever it cost them, and otherwise only when more than a second off.
    const wait = this.stall && typeof this.stall !== "string" && "arrived" in this.stall ? this.stall : null;
    const available = state.live ? state.live.seekable.at(-1)?.[1] ?? Infinity : end;
    const holdsEnough = ready && buffered !== null && (state.position + reserve >= available - driftTolerance ||
      canCatchUp(state, previous, wait, target, buffered, reserve, MOVE_RESERVE_SECONDS * playback.rate));
    if (wait?.starting && sliderStep) wait.starting = false;
    const tolerance = positionCommand ? commandTolerance : wait && !wait.starting && holdsEnough ? seekTolerance : periodicTolerance;
    // A running page can sample anywhere between sending the read and receiving its reply.
    const earliestTarget = state.paused ? target : Math.min(watchPosition(playback, readStart + this.offset), end);
    const behind = state.position < earliestTarget - tolerance;
    const displaced = behind || state.position > target + tolerance;
    const pauseChanged = force && prior && prior.paused !== playback.paused;
    if (!displaced && this.blockedReason === "local-seek") {
      this.blockedReason = null; this.changed();
    }
    // An iframe can report a shared seek one observation after dispatch.
    if (!positionCommand && displaced && (localSeek || !resumed && movedLocally && (bothPaused || previous.readyState >= HAVE_FUTURE_DATA))) {
      this.blockedReason = "local-seek"; this.changed();
    }
    const followPosition = explicit || this.blockedReason !== "local-seek";
    // A player that cannot tell what it holds rejoins at the first look that finds it playing again.
    const rejoin = resumed && displaced && !playback.paused && state.buffered === null;
    // Until they hold enough, a viewer behind the host can choose the move and the wait it may cost.
    const offerResync = !positionCommand && !rejoin && !holdsEnough &&
      (state.buffered === null || playback.paused ? displaced : behind);
    if (this.behindWithoutReserve !== offerResync) {
      this.behindWithoutReserve = offerResync;
      this.changed();
    }
    if (state.live && (displaced || seekChanged) && !buffered && !state.live.seekable.some(([start, end]) => start <= target && target <= end)) {
      await applyAlignment({ paused: true });
      this.error = "watch_live_position_unavailable"; this.changed();
      return false;
    }
    if (this.error === "watch_live_position_unavailable") { this.error = null; this.changed(); }
    if (seekChanged || followPosition && displaced && (positionCommand || rejoin || holdsEnough)) patch.position = target;
    if (playback.paused && (!state.paused || pauseChanged)) patch.paused = true;
    const needsRate = state.rate !== playback.rate || force && prior && prior.rate !== playback.rate;
    const rates = this.media.playbackRates?.();
    if (needsRate && (rates ? !rates.includes(playback.rate) : this.failure === playback.rate)) {
      if (this.failure === null) { this.setFailure(playback.rate, "watch_media_unsupported"); this.changed(); }
      if ((force || playback.paused) && Object.keys(patch).length) await applyAlignment(patch);
      return false;
    }
    if (typeof this.failure === "number") { this.setFailure(null); this.changed(); }
    if (needsRate) patch.rate = playback.rate;
    // The ended sample predates the seek. A rewind and play can arrive in one room update.
    const needsPlay = state.ended ? patch.position !== undefined && patch.position < state.position : state.paused || pauseChanged;
    if (!playback.paused && needsPlay && !this.blocked) patch.paused = false;
    // Rejoining while this patch is pending invalidates its clock alignment.
    this.alignedPlayback = playback;
    // Both the initial seek and a buffered host seek can wait for decoding. Let the running clock
    // tolerate that wait, but keep a subsequent slider step distinct.
    if (patch.position !== undefined && this.video && !playback.paused &&
      (seekChanged && buffered || !prior && !explicit && state.paused && buffered !== null && (!ready || buffered)))
      this.stall = "starting";
    else if (patch.position !== undefined && !positionCommand && buffered !== false) this.stall = { position: patch.position };
    else if (wait && holdsEnough && !displaced) this.stall = null;
    if (Object.keys(patch).length) await applyAlignment(patch);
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
    // A file can fail before the next sample records this playback change.
    if (patch.paused !== undefined && this.video?.paused === patch.paused && this.localState)
      this.observe({ ...this.localState, paused: patch.paused });
    // A player that already waits reports no further wait for its next position.
    if (this.ownerWaiting) void this.queuePublication("waiting").catch(() => {});
  }
  private async apply(patch: WatchMediaPatch): Promise<void> {
    try {
      if (patch.position !== undefined && this.presentation.kind === "external" && this.media.seekEvents !== false)
        this.issuedSeek = { position: patch.position, at: performance.now() };
      await this.media.patch(patch);
      if (this.error === "watch_live_position_unavailable" && patch.position !== undefined) this.error = null;
      if (this.media.seekEvents === false && Object.keys(patch).length)
        await this.readMedia().then(state => this.observe(state), (error: unknown) => this.failMedia(error, true));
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
  /** Plays as soon as the media may: an embed takes no play before its stage shows it. A viewer's play ends with the room's. */
  async start(): Promise<void> {
    if (!this.owner && this.playback?.paused) return;
    if (this.media.playbackAvailable?.() !== false) return this.play();
    this.startsWhenShown = true;
  }
  async resume(): Promise<void> {
    if (!await this.align(true, true)) return;
    if (this.blockedReason === "local-seek" || this.playback?.paused && !this.owner) {
      this.blockedReason = null; this.changed();
    }
    await this.start();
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
    this.stopObserving();
    this.media.close();
  }
  private stopObserving(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.unlisten();
  }
}
