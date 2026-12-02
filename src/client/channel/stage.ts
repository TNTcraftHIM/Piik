import { CaptureQualityRollbackError } from "./media";
import type { AppPage, ChannelApp } from "./app-link";
import type { EncodingExecution } from "../native/wire";
import type { CommentaryInput } from "../media/host-audio";
import { supportsCaptureProfile, type QualityProfile } from "../media/quality";
import type { BrowserVideoCodecMode, BrowserVideoCodecPreference } from "../webrtc/video-codec";
import type { NativeCaptureSelection } from "../native/capture-selection";
import { sourceActionKey, type SourceTarget, type SourceMicrophoneConfiguration } from "./types";
import type { WatchMedia } from "./watch-media";
import type { WatchPlayer } from "./watch-playback";
import type { WatchMediaSources, observeWatchSources } from "./watch-page-media";
import { debugEvent } from "../lib/debug";
import type { ChannelSnapshot, WatchSource } from "./protocol";
import { sameWatchByteSource } from "./watch-bytes";
import { can } from "./protocol";

export interface SourceSelection {
  readonly target: SourceTarget;
  readonly order: number;
  screenId?: string;
  watchId?: string;
  soundScope?: string;
  controller: AbortController;
  committing: boolean;
  prepared?: { source: WatchSource; media: WatchMedia };
  watchCandidate?: WatchPlayer;
  browserCaptureGranted?: boolean;
  releaseBrowserCandidate?: () => void;
  readonly borrowed: boolean;
  // Scopes Native media preparation and cancellation on a borrowed page until confirmation.
  pendingCandidateId?: string;
  readonly page?: AppPage;
  watchSources?: { candidateId: string } & WatchMediaSources;
  discovery?: ReturnType<typeof observeWatchSources>;
}

interface ActiveSourceSelection extends SourceSelection {
  page?: AppPage;
  releasePage?: () => void;
}

export interface ScreenShare {
  id: string;
  order: number;
  armedTarget?: SourceTarget;
  soundScope?: string;
  qualityEdit?: { current(): boolean; requested: QualityProfile; promise: Promise<void> };
  paused?: boolean;
  profile: QualityProfile;
  codecMode: BrowserVideoCodecMode;
  encodingExecution: EncodingExecution;
  codec?: BrowserVideoCodecPreference;
  volume: { level: number; muted: boolean };
  microphone: CommentaryInput;
  microphoneChange?: {
    current(): boolean;
    requested?: { settings: SourceMicrophoneConfiguration; started?: Promise<void> };
    promise: Promise<void>;
  };
  audioChange?: Promise<void>;
  requestedAudioBitrate?: number;
  native?: NativeCaptureSelection;
}

interface ScreenQualityEffects {
  local(id: string): object | undefined;
  app(): ChannelApp | undefined;
  configure(id: string, profile: QualityProfile, current: () => boolean): Promise<void>;
  retire(id: string): Promise<void>;
  remember(profile: QualityProfile): void;
}

/** The local stage in one room owns selection, screen identity and watch-player resources. */
export class Stage {
  private readonly selections = new Map<string, ActiveSourceSelection>();
  readonly screens = new Map<string, ScreenShare>();
  private readonly watchOrder = new WeakMap<WatchPlayer, number>();
  private nextOrder = 0;
  private readonly players = new Map<string, WatchPlayer>();
  private readonly preparations = new Map<string, WatchPlayer>();

  constructor(readonly roomId: string, private readonly screenPresent: (id: string) => boolean,
    private readonly changed: () => void, private readonly quality: ScreenQualityEffects) {}

  sourceSelections(): IterableIterator<SourceSelection> { return this.selections.values(); }
  sourceSelection(target: SourceTarget): SourceSelection | undefined { return this.selections.get(sourceActionKey(this.roomId, target)); }
  current(selection: SourceSelection): boolean { return this.sourceSelection(selection.target) === selection; }
  get empty(): boolean { return !this.selections.size && !this.screens.size && !this.players.size && !this.preparations.size; }

  selectionFor(target: SourceTarget): SourceSelection | undefined {
    return this.sourceSelection(target) ?? [...this.selections.values()].find(selection =>
      target.kind === "screen" && selection.screenId === target.id || target.kind === "watch" && selection.watchId === target.id);
  }

  screenFor(target: SourceTarget): ScreenShare | undefined {
    const id = this.sourceSelection(target)?.screenId;
    if (id) return this.screens.get(id);
    if (target.kind !== "watch") return this.screens.get(target.id);
    return [...this.screens.values()].find(screen => screen.armedTarget?.kind === "watch" && screen.armedTarget.id === target.id);
  }

  shareTargets(): SourceTarget[] {
    const rows = new Map<string, { target: SourceTarget; order: number }>();
    const put = (target: SourceTarget, order: number) => rows.set(sourceActionKey(this.roomId, target), { target, order });
    for (const [id, player] of this.players)
      if (player.owner && player.mode) put({ kind: "watch", id }, this.watchOrder.get(player)!);
    for (const share of this.screens.values())
      put(share.armedTarget?.kind === "watch" ? share.armedTarget : { kind: "screen", id: share.id }, share.order);
    for (const selection of this.selections.values()) {
      if (selection.screenId) rows.delete(sourceActionKey(this.roomId, { kind: "screen", id: selection.screenId }));
      if (selection.watchId) rows.delete(sourceActionKey(this.roomId, { kind: "watch", id: selection.watchId }));
      put(selection.target, selection.order);
    }
    return [...rows.values()].sort((a, b) => a.order - b.order).map(row => row.target);
  }

  watches(): IterableIterator<[string, WatchPlayer]> { return this.players.entries(); }
  hasJoiningCandidate(id: string): boolean {
    const candidate = this.preparations.get(id);
    return !!candidate?.mode && candidate !== this.players.get(id);
  }
  retireJoiningCandidates(): void {
    for (const id of this.preparations.keys()) {
      if (this.hasJoiningCandidate(id)) this.retireCandidate(id);
    }
  }
  watch(id: string): WatchPlayer | undefined { return this.players.get(id); }
  candidate(id: string): WatchPlayer | undefined { return this.preparations.get(id); }

  sourceEditPending(id: string): boolean {
    return !!this.selectionFor({ kind: "screen", id }) || !!this.screens.get(id)?.qualityEdit?.current();
  }
  screenQuality(id: string) {
    const share = this.screens.get(id);
    if (!share) return undefined;
    return { applied: share.profile, requested: share.qualityEdit?.current() ? share.qualityEdit.requested : share.profile };
  }

  setScreenQuality(id: string, requested: QualityProfile): Promise<void> {
    const share = this.screens.get(id);
    if (!share || this.selectionFor({ kind: "screen", id }) || share.audioChange) return Promise.reject(new Error("capture_unavailable"));
    const profile = { ...requested, maxAudioBitrate: share.profile.maxAudioBitrate };
    if (!supportsCaptureProfile(profile)) return Promise.reject(new Error("capture_quality_unsupported"));
    const local = this.quality.local(id), app = this.quality.app();
    const captureId = app?.captureId(id);
    if (!local && !captureId) return Promise.reject(new Error("capture_unavailable"));
    const running = share.qualityEdit;
    if (running?.current()) {
      running.requested = profile;
      this.changed();
      return running.promise;
    }
    const current = (): boolean => share.qualityEdit === edit && this.screens.get(share.id) === share && (local ? this.quality.local(id) === local
      : this.quality.app() === app && app?.captureId(id) === captureId);
    // Subscribers can issue another edit synchronously as soon as pending is projected.
    let settle!: (work: Promise<void>) => void;
    const promise = new Promise<void>(resolve => { settle = resolve; });
    const edit = share.qualityEdit = { current, requested: profile, promise };
    this.changed();
    const apply = async () => {
      try {
        while (current()) {
          const next = edit.requested;
          try {
            if (local) await this.quality.configure(id, next, current);
            else await app!.setCaptureQuality(id, next);
          } catch (error) {
            if (!current()) break;
            if (error instanceof CaptureQualityRollbackError) {
              try { await this.quality.retire(id); }
              catch (retirement) { error.errors.push(retirement); }
              throw error;
            }
            if (edit.requested !== next) continue;
            throw error;
          }
          if (!current()) break;
          share.profile = next;
          if (edit.requested === next) {
            share.qualityEdit = undefined;
            this.quality.remember(next);
            return;
          }
          this.changed();
        }
        throw new DOMException("Capture cancelled", "AbortError");
      } catch (error) {
        if (share.qualityEdit === edit) share.qualityEdit = undefined;
        this.changed();
        throw error;
      }
    };
    settle(apply());
    return promise;
  }

  allocateOrder(): number { return ++this.nextOrder; }

  selectSource(target: SourceTarget, page?: AppPage): SourceSelection {
    const previous = this.selectionFor(target);
    if (previous?.committing || previous && previous !== this.sourceSelection(target)) throw new Error("operation_pending");
    const screen = target.kind === "screen" ? this.screens.get(target.id) : undefined;
    const player = target.kind === "watch" ? this.players.get(target.id) : undefined;
    if (target.kind === "screen" && !screen || target.kind === "watch" && (!player?.owner || !player.mode))
      throw new Error(target.kind === "screen" ? "capture_unavailable" : "watch_unavailable");
    if (target.kind === "add" && !previous && (this.screens.has(target.id) || this.players.has(target.id))) throw new Error("operation_pending");
    if (previous) this.finishSelection(previous);
    const selection: ActiveSourceSelection = { target, order: previous?.order ?? screen?.order ?? (player && this.watchOrder.get(player)) ?? ++this.nextOrder,
      controller: new AbortController(), committing: false, borrowed: !!page };
    if (page) this.usePage(selection, page, page.hold());
    this.selections.set(sourceActionKey(this.roomId, target), selection);
    return selection;
  }

  async openPage(selection: SourceSelection, app: ChannelApp, url: string): Promise<void> {
    const page = await app.preparePage(url, this.changed, selection.controller.signal);
    const current = this.selections.get(sourceActionKey(this.roomId, selection.target));
    if (current !== selection) {
      page.close();
      throw new DOMException("Cancelled", "AbortError");
    }
    this.usePage(current, page, () => page.close());
    page.enableSharePicker();
  }

  private usePage(selection: ActiveSourceSelection, page: AppPage, release: () => void): void {
    selection.page = page;
    selection.releasePage = release;
    const unlisten = page.listen(event => {
      if (event === "closed" && this.current(selection)) {
        this.finishSelection(selection);
        this.changed();
      }
    });
    selection.controller.signal.addEventListener("abort", unlisten, { once: true });
  }

  updateAvailability(available: boolean): void {
    if (!available) for (const selection of this.selections.values()) this.finishSelection(selection);
  }

  selectScreen(selection: SourceSelection, share: ScreenShare, defaults?: Pick<ScreenShare, "profile" | "codecMode" | "encodingExecution">):
    { share: ScreenShare; selection: SourceSelection; current(): boolean } {
    if (share.audioChange || share.microphoneChange?.current() || share.qualityEdit?.current()) throw new Error("operation_pending");
    // An armed OBS permission retains the publication ID until a new capture starts.
    if (defaults && !this.quality.local(share.id) && !this.quality.app()?.hasCapture(share.id)) {
      Object.assign(share, defaults, { codec: undefined });
    }
    selection.screenId = share.id;
    this.screens.set(share.id, share);
    return { share, selection, current: () => this.screens.get(share.id) === share && this.current(selection) };
  }

  finishSelection(selection: SourceSelection): void {
    const current = this.selections.get(sourceActionKey(this.roomId, selection.target));
    if (current !== selection) return;
    this.selections.delete(sourceActionKey(this.roomId, selection.target));
    const candidateId = selection.pendingCandidateId;
    delete selection.pendingCandidateId;
    const prepared = selection.prepared;
    delete selection.prepared;
    if (!selection.watchCandidate) prepared?.media.close();
    if (candidateId || !selection.watchCandidate && prepared?.media.retainedByteSource) void selection.page?.stopMedia(candidateId).catch(() => {});
    selection.controller.abort();
    selection.releaseBrowserCandidate?.();
    current.releasePage?.();
    if (!selection.committing) {
      if (selection.watchCandidate) selection.watchCandidate.close();
    }
    if (selection.screenId) this.forgetInactiveScreen(selection.screenId);
  }

  forgetInactiveScreen(id: string): void {
    if (!this.selectionFor({ kind: "screen", id }) && !this.screenPresent(id)) this.screens.delete(id);
  }

  restoreScreen(share: ScreenShare): void {
    this.screens.set(share.id, share);
    this.nextOrder = Math.max(this.nextOrder, share.order);
  }

  screenRemoved(id: string): void { this.screens.delete(id); }

  prepareWatch(id: string, player: WatchPlayer): void {
    const previous = this.preparations.get(id);
    this.preparations.set(id, player);
    if (previous !== player) previous?.close();
  }

  /** An embed may remain a preparation until its newly active picture is presented. */
  finishWatchPreparation(id: string, player: WatchPlayer): void {
    if (this.preparations.get(id) === player) this.preparations.delete(id);
  }

  useWatch(id: string, player: WatchPlayer, order?: number): void {
    const previous = this.players.get(id);
    this.players.set(id, player);
    if (player.owner) this.watchOrder.set(player, order ?? (previous && this.watchOrder.get(previous)) ?? ++this.nextOrder);
    if (previous !== player) previous?.close();
  }

  confirmWatch(id: string, player: WatchPlayer): void {
    if (this.preparations.get(id) !== player) throw new DOMException("Cancelled", "AbortError");
    this.preparations.delete(id);
    this.useWatch(id, player);
  }

  retireCandidate(id: string): WatchPlayer | undefined {
    const candidate = this.preparations.get(id);
    if (!candidate) return;
    this.preparations.delete(id);
    candidate.close();
    this.changed();
    return candidate;
  }

  retireWatch(id: string, reason?: string): void {
    const player = this.players.get(id);
    if (player?.owner && reason) {
      const pageId = player.media.page?.id;
      debugEvent("channel", "watch-owner-retired", { activityId: id, reason, ...(pageId && { pageId }) });
    }
    this.players.delete(id);
    player?.close();
  }

  reconcileWatches(state: ChannelSnapshot, previous: ChannelSnapshot | undefined,
    restoring: boolean, stopOwner: (id: string) => void): void {
    const room = state.channel.rooms.find(room => room.id === this.roomId);
    const available = !!room && can(room, "read") && room.available;
    for (const [id] of this.preparations) {
      if (!available || !state.watchActivities.some(activity => activity.id === id)) this.retireCandidate(id);
    }
    for (const [id, player] of this.players) {
      const activity = state.watchActivities.find(value => value.id === id);
      const previousActivity = previous?.watchActivities.find(value => value.id === id);
      if (!can(room, "read") || (!activity && (!available || previousActivity || ![...this.selections.values()].some(selection => selection.watchCandidate === player)))) {
        this.retireWatch(id, "activity-removed");
      } else if (!player.owner && (!restoring || player.signal.aborted) && !state.watchSubscriptions.some(value => value.id === id)
        && previous?.watchSubscriptions.some(value => value.id === id)) this.retireWatch(id);
      else if (activity) {
        const retained = player.media.retainedByteSource;
        if (player.owner && retained && !state.sessions.some(session => session.id === retained.sessionId)) {
          stopOwner(id);
          continue;
        }
        const previousSource = previousActivity?.byteSource;
        const nextSource = activity.byteSource;
        if (player.mode === "peer" && previousSource && !sameWatchByteSource(previousSource, nextSource)) {
          // Participation remains while this byte source and its reader retire.
          player.error = nextSource ? "watch_source_changed" : "watch_source_unavailable";
          player.close();
        } else player.update(activity.playback);
      }
    }
  }

  close(): void {
    for (const selection of this.selections.values()) this.finishSelection(selection);
    this.screens.clear();
    for (const id of this.preparations.keys()) this.retireCandidate(id);
    for (const id of this.players.keys()) this.retireWatch(id, "session-released");
  }
}
