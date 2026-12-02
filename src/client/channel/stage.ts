import { CaptureQualityRollbackError } from "./media";
import type { AppPage, ChannelApp } from "./app-link";
import type { EncodingExecution } from "../native/wire";
import type { CommentaryInput, HostAudio } from "../media/host-audio";
import { screenAudioBitrate, supportsCaptureProfile, type QualityProfile } from "../media/quality";
import type { BrowserVideoCodecMode, BrowserVideoCodecPreference } from "../webrtc/video-codec";
import type { NativeCaptureSelection } from "../native/capture-selection";
import { sourceActionKey, type SourceTarget, type SourceMicrophoneConfiguration, type SourceMicrophoneSettings } from "./types";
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

interface ScreenCaptureEffects {
  local(id: string): { readonly kind: "screen" | "voice"; readonly audio?: HostAudio } | undefined;
  app(): ChannelApp | undefined;
  configureQuality(id: string, profile: QualityProfile, current: () => boolean): Promise<void>;
  configureAudio(id: string, bitrate: number): Promise<void>;
  rememberAudioBitrate(bitrate: number): void;
  retire(id: string): Promise<void>;
  rememberQuality(profile: QualityProfile): void;
}

/** The local stage in one room owns selection, screen identity and watch-player resources. */
export class Stage {
  private readonly selections = new Map<string, ActiveSourceSelection>();
  readonly screens = new Map<string, ScreenShare>();
  private readonly watchOrder = new WeakMap<WatchPlayer, number>();
  private nextOrder = 0;
  private readonly players = new Map<string, WatchPlayer>();
  private readonly preparations = new Map<string, WatchPlayer>();

  constructor(readonly roomId: string, private readonly changed: () => void, private readonly capture: ScreenCaptureEffects) {}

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
    const local = this.capture.local(id), app = this.capture.app();
    const captureId = app?.captureId(id);
    if (!local && !captureId) return Promise.reject(new Error("capture_unavailable"));
    const running = share.qualityEdit;
    if (running?.current()) {
      running.requested = profile;
      this.changed();
      return running.promise;
    }
    const current = (): boolean => share.qualityEdit === edit && this.screens.get(share.id) === share && (local ? this.capture.local(id) === local
      : this.capture.app() === app && app?.captureId(id) === captureId);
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
            if (local) await this.capture.configureQuality(id, next, current);
            else await app!.setCaptureQuality(id, next);
          } catch (error) {
            if (!current()) break;
            if (error instanceof CaptureQualityRollbackError) {
              try { await this.capture.retire(id); }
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
            this.capture.rememberQuality(next);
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

  sourceAudio(publicationId: string) {
    const share = this.screens.get(publicationId);
    if (!share) return undefined;
    const local = this.capture.local(publicationId);
    const app = this.capture.app();
    const canMute = !!local?.audio?.outputGainAvailable || !!app?.hasSourceAudioControl(publicationId);
    if (!local && !canMute) return undefined;
    const sourceAudioAvailable = local ? !!local.audio?.sourceAudioAvailable : !!app?.hasSourceAudio(publicationId);
    const hasAudio = local ? !!local.audio?.audioAvailable : sourceAudioAvailable || !!app?.sourceMicrophone(publicationId)?.enabled;
    return { ...share.volume, bitrate: screenAudioBitrate(share.profile.maxAudioBitrate),
      sourceAudioAvailable, hasAudio, available: hasAudio && (!local || !!local.audio?.outputGainAvailable), canMute,
      busy: this.sourceEditPending(publicationId) && !app?.hasSourceAudioControl(publicationId) };
  }

  setSourceAudio(publicationId: string, settings: { bitrate?: number; level?: number; muted?: boolean }): Promise<void> {
    const share = this.screens.get(publicationId);
    const local = this.capture.local(publicationId);
    const stopping = settings.bitrate === undefined && (settings.muted === true || settings.level === 0) && !!local?.audio?.outputGainAvailable;
    const native = this.capture.app()?.hasSourceAudioControl(publicationId);
    if (!share || this.sourceEditPending(publicationId) && !(settings.bitrate === undefined && (stopping || native)))
      return Promise.reject(new Error("capture_unavailable"));
    const volume = { level: settings.level ?? share.volume.level, muted: settings.muted ?? share.volume.muted };
    const profile = { ...share.profile, maxAudioBitrate: settings.bitrate ?? screenAudioBitrate(share.profile.maxAudioBitrate) };
    if (!supportsCaptureProfile(profile) || !Number.isFinite(volume.level) || volume.level < 0 || volume.level > 2) return Promise.reject(new Error("invalid_audio_settings"));
    let appliedVolume = share.volume, appliedProfile = share.profile;
    if (settings.bitrate !== undefined) share.requestedAudioBitrate = settings.bitrate;
    share.profile = profile; share.volume = volume;
    if (stopping) local!.audio!.setVolume(0);
    if (share.audioChange) {
      this.changed();
      return share.audioChange;
    }
    const current = () => this.screens.get(publicationId) === share;
    const apply = async () => {
      try {
        do {
          const volume = share.volume, profile = share.profile;
          const requestedBitrate = share.requestedAudioBitrate;
          const local = this.capture.local(publicationId);
          try {
            if (local) {
              const gain = volume.muted ? 0 : volume.level;
              if (local.audio?.outputGainAvailable) local.audio.setVolume(gain);
              else if (gain !== (appliedVolume.muted ? 0 : appliedVolume.level)) throw new Error("source_audio_unavailable");
              appliedVolume = volume;
              await this.capture.configureAudio(publicationId, profile.maxAudioBitrate!);
              if (!current() || this.capture.local(publicationId) !== local) throw new DOMException("Capture cancelled", "AbortError");
              appliedProfile = profile;
            }
            const app = this.capture.app();
            if (app?.hasSourceAudioControl(publicationId)) {
              await app.setSourceAudio(publicationId, profile.maxAudioBitrate!, volume.muted ? 0 : volume.level);
              if (this.capture.app() !== app) throw new DOMException("Capture cancelled", "AbortError");
            } else if (!local) throw new Error("capture_unavailable");
          } catch (error) {
            if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            if (volume !== share.volume) continue;
            // The Browser adopted this gain when it took over the publication.
            if (!local && this.capture.local(publicationId)) return;
            throw error;
          }
          if (!current()) throw new DOMException("Capture cancelled", "AbortError");
          appliedVolume = volume; appliedProfile = profile;
          if (requestedBitrate !== undefined) {
            if (share.requestedAudioBitrate === requestedBitrate) share.requestedAudioBitrate = undefined;
            this.capture.rememberAudioBitrate(requestedBitrate);
          }
          if (volume === share.volume) return;
        } while (current());
        throw new DOMException("Capture cancelled", "AbortError");
      } catch (error) {
        if (current()) {
          share.volume = appliedVolume;
          share.profile = { ...share.profile, maxAudioBitrate: appliedProfile.maxAudioBitrate };
          this.changed();
        }
        throw error;
      }
    };
    share.audioChange = apply().finally(() => { share.audioChange = undefined; share.requestedAudioBitrate = undefined; this.changed(); });
    this.changed();
    return share.audioChange;
  }

  sourceMicrophone(publicationId: string) {
    const share = this.screens.get(publicationId);
    if (!share) return undefined;
    const local = this.capture.local(publicationId);
    const browser = local?.kind === "screen", app = this.capture.app();
    const actual = browser ? { ...share.microphone, enabled: !!local.audio?.microphoneEnabled }
      : app?.sourceMicrophone(publicationId) ?? { enabled: false, deviceId: "", volume: 1 };
    return { ...actual, browser, canDisable: browser ? !!local.audio : !!app?.hasSourceAudioControl(publicationId),
      available: browser ? !!local.audio?.outputGainAvailable : !!app?.hasSourceAudioControl(publicationId),
      requested: share.microphoneChange?.current() ? share.microphoneChange.requested?.settings ?? actual : actual };
  }

  setSourceMicrophone(publicationId: string, settings: SourceMicrophoneSettings): Promise<void> {
    const share = this.screens.get(publicationId);
    const actual = this.sourceMicrophone(publicationId);
    const local = this.capture.local(publicationId), app = this.capture.app();
    const stopping = settings.enabled === false && actual?.canDisable;
    if (!share || this.selectionFor({ kind: "screen", id: publicationId }) && !stopping || !actual?.available) return Promise.reject(new Error("microphone_unavailable"));
    const running = share.microphoneChange?.current() ? share.microphoneChange : undefined;
    if (running && !running.requested && !stopping) return running.promise;
    const next = { ...actual.requested, ...settings };
    if (!Number.isFinite(next.volume) || next.volume < 0 || next.volume > 2) return Promise.reject(new Error("invalid_audio_settings"));
    type Edit = NonNullable<ScreenShare["microphoneChange"]>;
    const request: NonNullable<Edit["requested"]> = { settings: next };
    const applyNative = ({ enabled, deviceId, volume }: SourceMicrophoneConfiguration) =>
      app!.setSourceMicrophone(publicationId, this.roomId, { enabled, deviceId, volume });
    if (running) {
      running.requested = request;
      if (stopping && local?.audio) void local.audio.setMicrophone(false, share.microphone);
      else if (stopping && app) {
        // Start immediately to cancel Native preparation. The loop awaits this same request.
        request.started = applyNative(next);
        void request.started.catch(() => {});
      }
      this.changed();
      return running.promise;
    }
    const captureId = app?.captureId(publicationId);
    if (!local && !captureId) return Promise.reject(new Error("microphone_unavailable"));
    const current = (): boolean => share.microphoneChange === edit && this.screens.get(publicationId) === share
      && (local ? this.capture.local(publicationId) === local : this.capture.app() === app && app?.captureId(publicationId) === captureId);
    let settle!: (work: Promise<void>) => void;
    const promise = new Promise<void>(resolve => { settle = resolve; });
    const edit: Edit = share.microphoneChange = { current, requested: request, promise };
    const apply = async () => {
      try {
        while (current()) {
          const requested = edit.requested;
          if (!requested) throw new DOMException("Capture cancelled", "AbortError");
          const wanted = requested.settings;
          try {
            if (local?.kind === "screen" && local.audio) {
              const input = { deviceId: wanted.deviceId, volume: wanted.volume,
                voiceProcessing: wanted.voiceProcessing ?? share.microphone.voiceProcessing };
              if (wanted.enabled !== local.audio.microphoneEnabled || wanted.enabled && (input.deviceId !== share.microphone.deviceId
                || input.voiceProcessing !== share.microphone.voiceProcessing)) await local.audio.setMicrophone(wanted.enabled, input);
              else {
                local.audio.microphoneVolume(input.volume);
                await Promise.resolve(); // Gain edits share the same latest-wanted operation.
              }
              if (!current()) throw new DOMException("Capture cancelled", "AbortError");
              share.microphone = input;
            } else {
              await (requested.started ?? applyNative(wanted));
              if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            }
          } catch (error) {
            if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            if (edit.requested && requested !== edit.requested) continue;
            throw error;
          }
          if (requested === edit.requested) return;
          this.changed();
        }
        throw new DOMException("Capture cancelled", "AbortError");
      } finally {
        if (share.microphoneChange === edit) share.microphoneChange = undefined;
        this.changed();
      }
    };
    settle(apply());
    return promise;
  }

  async cancelScreenSelection(target: SourceTarget): Promise<void> {
    const share = this.screenFor(target);
    const selection = this.sourceSelection(target);
    if (selection?.committing) return;
    if (selection) { this.finishSelection(selection); this.changed(); }
    if (!share || !selection && (!share.microphoneChange?.current() || this.capture.local(share.id))) return;
    if (!selection) share.microphoneChange!.requested = undefined;
    // A ready OBS input may be waiting for this independent picker to close.
    const app = this.capture.app();
    if (!selection || app?.externalInput(share.id)?.state !== "prepared") await app?.cancelCapture(share.id);
    this.changed();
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
    if (defaults && !this.capture.local(share.id) && !this.capture.app()?.hasCapture(share.id)) {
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
    if (!this.selectionFor({ kind: "screen", id }) && !this.capture.local(id) && !this.capture.app()?.screens.has(id)) this.screens.delete(id);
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
