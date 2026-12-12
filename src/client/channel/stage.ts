import { CaptureQualityRollbackError, type ChannelMedia } from "./media";
import type { AppPage, ChannelApp } from "./app-link";
import type { NativeCaptureTarget, EncodingExecution } from "../native/wire";
import { HostAudio, type CommentaryInput } from "../media/host-audio";
import { captureBrowserSource, diagnosticCaptureSettings, setMediaPaused, screenVideoSettings, screenContentHint, type BrowserCaptureSource, screenAudioBitrate, supportsCaptureProfile, type QualityProfile } from "../media/quality";
import { switchableCodecPreferences, automaticVideoCodecPreference, isBetterVideoCodec, manualVideoCodecPreference, pagePicksFloor, sendableBetterVideoCodecs, type BrowserVideoCodec, type BrowserVideoCodecMode, type BrowserVideoCodecPreference } from "../webrtc/video-codec";
import { audioApplicationKey, type NativeCaptureSelection } from "../native/capture-selection";
import { sourceActionKey, type SourceTarget, type SourceMicrophoneConfiguration, type SourceMicrophoneSettings } from "./types";
import type { WatchMedia } from "./watch-media";
import type { WatchPlayer } from "./watch-playback";
import type { WatchMediaSources, observeWatchSources } from "./watch-page-media";
import { debugEvent, debugOperation } from "../lib/debug";
import type { ChannelCommand, ChannelSnapshot, ScreenSource, WatchSource, WatchActivity } from "./protocol";
import { sameWatchByteSource } from "./watch-bytes";
import { can } from "./protocol";
import { MAX_NAME_UNITS } from "../../shared/core-limits";
import { preferredVideoCodecForTrack } from "../webrtc/video-codec-preflight";

async function waitForDisplaySurface(track: MediaStreamTrack, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (track.readyState !== "live") throw new Error("capture_unavailable");
  const complete = debugOperation("capture", "display-unmute");
  const listeners = new AbortController();
  try {
    await new Promise<void>((resolve, reject) => {
      track.addEventListener("unmute", () => resolve(), { signal: listeners.signal });
      track.addEventListener("ended", () => reject(new Error("capture_unavailable")), { signal: listeners.signal });
      signal.addEventListener("abort", () => reject(signal.reason), { signal: listeners.signal });
    });
    complete("available");
  } catch (error) {
    complete(signal.aborted ? "cancelled" : "failed", {}, error);
    throw error;
  } finally { listeners.abort(); }
}

export function captureSource(track: MediaStreamTrack | undefined, camera = false): ScreenSource {
  const label = track?.label?.trim() ?? "";
  // Chromium DeviceName exposes DesktopMediaID or a generated tab token, not a content title.
  // chrome/browser/media/webrtc/desktop_capture_devices_util.cc (DeviceName).
  if (!camera && (/^(?:screen|window):-?\d+:-?\d+(?::s)?$/.test(label)
    || /^(?:current-)?web-contents-media-stream:\/\/[A-F0-9]{32}$/.test(label))) return { kind: "screen", name: null };
  let name = "";
  for (const character of label) {
    if (name.length + character.length > MAX_NAME_UNITS) break;
    name += character;
  }
  return { kind: camera ? "camera" : "screen", name: name || null };
}

export interface SourceSelection {
  readonly target: SourceTarget;
  readonly order: number;
  screenId?: string;
  soundScope?: string;
  controller: AbortController;
  committing: boolean;
  prepared?: { source: WatchSource; media: WatchMedia };
  browserCaptureGranted?: boolean;
  releaseBrowserCandidate?: () => void;
  readonly borrowed: boolean;
  completeDiagnostic?: ReturnType<typeof debugOperation>;
  // Scopes Native media preparation and cancellation on a borrowed page until confirmation.
  pendingCandidateId?: string;
  readonly page?: AppPage;
  watchSources?: { candidateId: string } & WatchMediaSources;
  discovery?: ReturnType<typeof observeWatchSources>;
}

/** Gives up the preview a selection holds and leaves the selection open for another. */
export async function releasePreparedWatch(selection: SourceSelection): Promise<void> {
  const prepared = selection.prepared;
  if (!prepared) return;
  delete selection.prepared;
  prepared.media.close();
  if (prepared.media.retainedByteSource) await selection.page?.stopMedia(selection.pendingCandidateId);
}

interface HostWatchCandidate {
  readonly selection: SourceSelection;
  readonly id: string;
  readonly player: WatchPlayer;
  readonly preview?: SourceSelection["prepared"];
}

interface ActiveSourceSelection extends SourceSelection {
  page?: AppPage;
  releasePage?: () => void;
  watchCandidate?: HostWatchCandidate;
}

export interface BrowserPublication {
  admitted: boolean;
  stream: MediaStream;
  initialSettings: ReturnType<typeof diagnosticCaptureSettings>;
  audio?: HostAudio;
  camera?: boolean;
  source?: ScreenSource;
  readmission?: AbortController;
  previousId?: string;
  readmissionSettings?: { title: string | null; directLimit?: number };
  unobserve?: () => void;
}

function pauseBrowserTracks({ stream, audio }: BrowserPublication, paused: boolean): void {
  setMediaPaused(stream, paused);
  if (audio) setMediaPaused(audio.sourceStream, paused);
}

export interface ScreenShare {
  browser?: BrowserPublication;
  id: string;
  order: number;
  armedTarget?: SourceTarget;
  previewFailure?: string;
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

type ScreenDefaults = Pick<ScreenShare, "profile" | "codecMode" | "encodingExecution">;
type SoundOptions = Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">;

interface ScreenSelection {
  selection: SourceSelection;
  share: ScreenShare;
  current(): boolean;
}

export interface BrowserCaptureCandidate {
  stream: MediaStream;
  audio?: HostAudio;
  video: MediaStreamTrack;
  metadata: ScreenSource;
  codec: BrowserVideoCodecPreference;
  codecMode: BrowserVideoCodecMode;
  available(): boolean;
  take(): void;
}

function makeScreen(id: string, order: number, defaults: ScreenDefaults): ScreenShare {
  return { id, order, ...defaults, volume: { level: 1, muted: false },
    microphone: { deviceId: "", volume: 1, voiceProcessing: true } };
}

interface ScreenCaptureEffects {
  app(): ChannelApp | undefined;
  media: Pick<ChannelMedia, "setLocal" | "hasLocal" | "takeLocal" | "removeLocal" | "configureLocal" | "configureLocalCodec" | "configureLocalAudio" | "localProfile" | "setLocalPaused">;
  request(command: Extract<ChannelCommand, { type: "publish" | "set_paused" | "set_title" | "set_screen_direct_limit" }>, signal?: AbortSignal): Promise<void>;
  remember(edit: { picture: QualityProfile } | { audioBitrate: number }): void;
  retire(id: string, expected: BrowserPublication): Promise<void>;
}

/** The local stage in one room owns selection, screen identity and watch-player resources. */
export class Stage {
  private readonly selections = new Map<string, ActiveSourceSelection>();
  readonly screens = new Map<string, ScreenShare>();
  private readonly watchOrder = new WeakMap<WatchPlayer, number>();
  private nextOrder = 0;
  private readonly watchReadmissions = new WeakMap<WatchPlayer, { id: string; previous: WatchActivity; lifetime: AbortController; submitted?: () => boolean }>();
  private readonly players = new Map<string, WatchPlayer>();
  private readonly preparations = new Map<string, WatchPlayer>();

  constructor(readonly roomId: string, private readonly changed: () => void, private readonly capture: ScreenCaptureEffects) {}

  sourceSelection(target: SourceTarget): SourceSelection | undefined { return this.selections.get(sourceActionKey(this.roomId, target)); }
  browserCapturePreparation(target: SourceTarget): "picker" | "preparing" | undefined {
    const selection = this.sourceSelection(target);
    const granted = selection?.browserCaptureGranted;
    return selection?.committing || granted === undefined ? undefined : granted ? "preparing" : "picker";
  }
  current(selection: SourceSelection): boolean { return !!this.activeSelection(selection); }
  get empty(): boolean { return !this.selections.size && !this.screens.size && !this.players.size && !this.preparations.size; }

  selectionFor(target: SourceTarget): SourceSelection | undefined {
    return this.sourceSelection(target) ?? [...this.selections.values()].find(selection =>
      target.kind === "screen" && selection.screenId === target.id || target.kind === "watch" && selection.watchCandidate?.id === target.id);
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
      if (selection.watchCandidate) rows.delete(sourceActionKey(this.roomId, { kind: "watch", id: selection.watchCandidate.id }));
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

  screenEncodingExecutionEditable(id: string): boolean {
    const share = this.screens.get(id);
    return !!share?.native && !share.browser && !!this.capture.app()?.supportsLiveCaptureEncoding(id);
  }

  async setScreenEncodingExecution(id: string, execution: EncodingExecution, signal: AbortSignal): Promise<void> {
    const share = this.screens.get(id);
    if (!share) throw new Error("capture_unavailable");
    await this.setNativeEncoding(share, share.codecMode, execution, signal);
  }

  private async setNativeEncoding(share: ScreenShare, mode: BrowserVideoCodecMode, execution: EncodingExecution, signal: AbortSignal): Promise<void> {
    const { id } = share;
    const app = this.capture.app();
    const capture = share.native;
    if (!capture || share.browser || !app?.supportsLiveCaptureEncoding(id) || this.sourceEditPending(id)) {
      throw new Error("capture_unavailable");
    }
    if (share.codecMode === mode && share.encodingExecution === execution) return;
    const codec = await app.setCaptureEncoding(id, mode, execution, signal);
    if (this.screens.get(id) !== share || share.browser || share.native !== capture || this.capture.app() !== app) {
      throw new DOMException("Capture replaced", "AbortError");
    }
    share.codec = pagePicksFloor(mode) ? automaticVideoCodecPreference(codec, mode) : manualVideoCodecPreference(codec);
    share.codecMode = mode;
    share.encodingExecution = execution;
    this.changed();
  }

  async setScreenCodec(id: string, mode: BrowserVideoCodecMode, signal: AbortSignal): Promise<void> {
    const share = this.screens.get(id);
    if (share && !share.browser) return this.setNativeEncoding(share, mode, share.encodingExecution, signal);
    const source = share?.browser;
    const track = source?.stream.getVideoTracks()[0];
    if (!share || !source?.admitted || !track || track.readyState !== "live") throw new Error("capture_unavailable");
    const checkSource = () => {
      signal.throwIfAborted();
      if (this.screens.get(id) !== share || share.browser !== source || source.stream.getVideoTracks()[0] !== track || track.readyState !== "live")
        throw new DOMException("Capture replaced", "AbortError");
    };
    try {
      const codec = pagePicksFloor(mode)
        ? automaticVideoCodecPreference(await preferredVideoCodecForTrack(track, signal,
          screenContentHint(share.profile.degradationPreference, source.source?.kind === "screen")), mode)
        : manualVideoCodecPreference(mode);
      checkSource();
      if (!switchableCodecPreferences(codec.primary)) throw new Error("video_codec_unsupported");
      const applying = this.capture.media.configureLocalCodec(id, codec);
      share.codec = codec;
      share.codecMode = mode;
      this.changed();
      await applying;
    } finally { checkSource(); }
  }

  setScreenQuality(id: string, requested: QualityProfile): Promise<void> {
    const share = this.screens.get(id);
    if (!share || this.selectionFor({ kind: "screen", id }) || share.audioChange) return Promise.reject(new Error("capture_unavailable"));
    const profile = { ...requested, maxAudioBitrate: share.profile.maxAudioBitrate };
    if (!supportsCaptureProfile(profile)) return Promise.reject(new Error("capture_quality_unsupported"));
    const local = share.browser, app = this.capture.app();
    const captureId = app?.captureId(id);
    if (!local && !captureId) return Promise.reject(new Error("capture_unavailable"));
    const running = share.qualityEdit;
    if (running?.current()) {
      running.requested = profile;
      this.changed();
      return running.promise;
    }
    const current = (): boolean => share.qualityEdit === edit && this.screens.get(share.id) === share && (local ? share.browser === local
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
            if (local) await this.capture.media.configureLocal(id, next, () => {
              if (!current()) throw new DOMException("Capture cancelled", "AbortError");
              return this.capture.request({ type: "publish", publication: { id, roomId: this.roomId, kind: "screen",
                videoSettings: screenVideoSettings(next) } });
            });
            else await app!.setCaptureQuality(id, next);
          } catch (error) {
            if (!current()) break;
            if (local && error instanceof CaptureQualityRollbackError) {
              try { await this.capture.retire(id, local); }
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
            this.capture.remember({ picture: next });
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
    const local = share.browser;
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
    const local = share?.browser;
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
          const local = share.browser;
          try {
            if (local) {
              const gain = volume.muted ? 0 : volume.level;
              if (local.audio?.outputGainAvailable) local.audio.setVolume(gain);
              else if (gain !== (appliedVolume.muted ? 0 : appliedVolume.level)) throw new Error("source_audio_unavailable");
              appliedVolume = volume;
              await this.capture.media.configureLocalAudio(publicationId, profile.maxAudioBitrate!);
              if (!current() || share.browser !== local) throw new DOMException("Capture cancelled", "AbortError");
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
            if (!local && share.browser) return;
            throw error;
          }
          if (!current()) throw new DOMException("Capture cancelled", "AbortError");
          appliedVolume = volume; appliedProfile = profile;
          if (requestedBitrate !== undefined) {
            if (share.requestedAudioBitrate === requestedBitrate) share.requestedAudioBitrate = undefined;
            this.capture.remember({ audioBitrate: requestedBitrate });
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
    const local = share.browser;
    const browser = !!local, app = this.capture.app();
    const actual = browser ? { ...share.microphone, enabled: !!local.audio?.microphoneEnabled }
      : app?.sourceMicrophone(publicationId) ?? { enabled: false, deviceId: "", volume: 1 };
    return { ...actual, browser, canDisable: browser ? !!local.audio : !!app?.hasSourceAudioControl(publicationId),
      available: browser ? !!local.audio?.outputGainAvailable : !!app?.hasSourceAudioControl(publicationId),
      requested: share.microphoneChange?.current() ? share.microphoneChange.requested?.settings ?? actual : actual };
  }

  setSourceMicrophone(publicationId: string, settings: SourceMicrophoneSettings): Promise<void> {
    const share = this.screens.get(publicationId);
    const actual = this.sourceMicrophone(publicationId);
    const local = share?.browser, app = this.capture.app();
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
      && (local ? share.browser === local : this.capture.app() === app && app?.captureId(publicationId) === captureId);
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
            if (local?.audio) {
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
    if (!share || !selection && (!share.microphoneChange?.current() || share.browser)) return;
    if (!selection) share.microphoneChange!.requested = undefined;
    // A ready OBS input may be waiting for this independent picker to close.
    const app = this.capture.app();
    if (!selection || app?.externalInput(share.id)?.state !== "prepared") await app?.cancelCapture(share.id);
    this.changed();
  }

  allocateOrder(): number { return ++this.nextOrder; }

  selectSource(target: SourceTarget, page?: AppPage, sourceKind = "webpage"): SourceSelection {
    const previous = this.selectionFor(target);
    if (previous?.committing || previous && previous !== this.sourceSelection(target)) throw new Error("operation_pending");
    const screen = target.kind === "screen" ? this.screens.get(target.id) : undefined;
    const player = target.kind === "watch" ? this.players.get(target.id) : undefined;
    if (target.kind === "screen" && !screen || target.kind === "watch" && (!player?.owner || !player.mode))
      throw new Error(target.kind === "screen" ? "capture_unavailable" : "watch_unavailable");
    if (target.kind === "add" && !previous && (this.screens.has(target.id) || this.players.has(target.id))) throw new Error("operation_pending");
    if (previous) this.finishSelection(previous, "replaced");
    const selection: ActiveSourceSelection = { target, order: previous?.order ?? screen?.order ?? (player && this.watchOrder.get(player)) ?? ++this.nextOrder,
      controller: new AbortController(), committing: false, borrowed: !!page };
    if (page) this.usePage(selection, page, page.hold());
    this.selections.set(sourceActionKey(this.roomId, target), selection);
    selection.completeDiagnostic = debugOperation("capture", "source-selection", {
      roomId: this.roomId, sourceKind, publicationId: screen?.id,
    });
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

  selectScreen(target: SourceTarget, defaults: ScreenDefaults, sourceKind = "screen"): ScreenSelection {
    const existing = this.screenFor(target);
    const selection = this.selectSource(target, undefined, sourceKind);
    try {
      const share = existing ?? makeScreen(target.kind === "watch" ? crypto.randomUUID() : target.id, selection.order, defaults);
      if (share.audioChange || share.microphoneChange?.current() || share.qualityEdit?.current()) throw new Error("operation_pending");
      // An armed OBS permission retains the publication ID until a new capture starts.
      if (existing && !share.browser && !this.capture.app()?.hasCapture(share.id)) {
        Object.assign(share, defaults, { codec: undefined });
      }
      selection.screenId = share.id;
      this.screens.set(share.id, share);
      this.changed();
      return { share, selection, current: () => this.screens.get(share.id) === share && this.current(selection) };
    } catch (error) { this.failSelection(selection, error); this.finishSelection(selection); throw error; }
  }

  async admitBrowser(id: string, defaults: ScreenDefaults, stream: MediaStream,
    { audio, camera, codec, source, signal }: { audio?: HostAudio; camera?: boolean; codec?: BrowserVideoCodecPreference; source?: ScreenSource; signal?: AbortSignal } = {}): Promise<string> {
    const existing = this.screens.get(id);
    const share = existing ?? makeScreen(id, this.allocateOrder(), defaults);
    if (!existing) this.restoreScreen(share);
    const record: BrowserPublication = { stream, audio, camera, source, admitted: false,
      initialSettings: diagnosticCaptureSettings(stream.getVideoTracks()[0]) };
    share.browser = record;
    try {
      this.capture.media.setLocal(id, stream, defaults.profile, codec);
      await this.capture.request({ type: "publish", publication: { id, roomId: this.roomId, kind: "screen",
        videoSettings: screenVideoSettings(defaults.profile), source: source ?? captureSource(stream.getVideoTracks()[0], camera) } }, signal);
      signal?.throwIfAborted();
      if (share.browser !== record) throw new DOMException("Capture cancelled", "AbortError");
      if (stream.getVideoTracks()[0]?.readyState === "ended") {
        void this.capture.retire(id, record).catch(() => {});
        throw new Error("capture_unavailable");
      }
      record.admitted = true;
      if (!existing) {
        share.profile = this.capture.media.localProfile(id) ?? defaults.profile;
        share.codec = codec;
      }
      this.observeBrowser(share, record);
      return id;
    } catch (error) {
      if (share.browser === record) {
        if (signal?.aborted) void this.capture.retire(id, record).catch(() => {});
        else {
          this.detachBrowser(id, record);
          this.forgetInactiveScreen(id);
          this.changed();
        }
      }
      throw error;
    }
  }

  installBrowserReplacement(share: ScreenShare, source: BrowserCaptureSource, candidate: BrowserCaptureCandidate,
    previous: BrowserPublication | undefined, confirmedPause: boolean): void {
    if (this.screens.get(share.id) !== share || share.browser !== previous) throw new DOMException("Capture cancelled", "AbortError");
    const retainedAudio = candidate.audio ? undefined : previous?.audio;
    const audio = candidate.audio ?? retainedAudio;
    if (!audio) throw new DOMException("Capture cancelled", "AbortError");
    const stream = retainedAudio ? retainedAudio.attach(candidate.stream, source)
      : audio.output(share.volume.muted ? 0 : share.volume.level);
    const paused = share.paused = (previous ? share.paused : undefined) ?? confirmedPause;
    const record = { stream, audio, camera: source === "camera", source: candidate.metadata, admitted: true,
      initialSettings: diagnosticCaptureSettings(stream.getVideoTracks()[0]) };
    pauseBrowserTracks(record, paused);
    share.browser = record;
    this.capture.media.setLocal(share.id, stream, share.profile, candidate.codec, paused);
    this.observeBrowser(share, record);
    candidate.take();
    share.codec = candidate.codec;
    share.codecMode = candidate.codecMode;
    if (!retainedAudio) previous?.audio?.dispose();
    previous?.unobserve?.();
    previous?.stream.getVideoTracks().forEach(track => track.stop());
  }

  private observeBrowser(share: ScreenShare, record: BrowserPublication): void {
    const track = record.stream.getVideoTracks()[0];
    if (!track) return;
    const ended = () => {
      if (share.browser === record) void this.capture.retire(share.id, record).catch(() => {});
    };
    track.addEventListener("ended", ended, { once: true });
    record.unobserve = () => track.removeEventListener("ended", ended);
  }

  browserSubmitted(id: string): boolean { return this.capture.media.hasLocal(id); }

  detachBrowser(id: string, expected: BrowserPublication): boolean {
    const share = this.screens.get(id);
    if (share?.browser !== expected) return false;
    delete share.browser;
    expected.readmission?.abort();
    expected.unobserve?.();
    expected.audio?.dispose();
    if (expected.readmission) {
      this.capture.media.takeLocal(id);
      expected.stream.getTracks().forEach(track => track.stop());
    } else this.capture.media.removeLocal(id);
    return true;
  }

  setBrowserPaused(share: ScreenShare, paused: boolean): void {
    if (!share.browser) return;
    share.paused = paused;
    pauseBrowserTracks(share.browser, paused);
    this.capture.media.setLocalPaused(share.id, paused);
  }

  reconcileBrowsers(publications: ChannelSnapshot["publications"]): void {
    for (const share of this.screens.values()) {
      const record = share.browser;
      if (!record) continue;
      const publication = publications.find(value => value.kind === "screen" && value.roomId === this.roomId && value.id === share.id);
      if (publication) {
        pauseBrowserTracks(record, share.paused ?? publication.paused);
      } else if (record.admitted) {
        this.detachBrowser(share.id, record);
        this.forgetInactiveScreen(share.id);
      }
    }
  }

  private soundScope(source?: NativeCaptureTarget, options?: SoundOptions): string {
    if (source?.kind === "window") return `process:${audioApplicationKey(source)}`;
    if (options?.excludeAudio) return `excluding:${audioApplicationKey(options.excludeAudio)}`;
    if (options?.renderEndpointId) return `endpoint:${options.renderEndpointId}`;
    return "system";
  }

  soundCarrier(target: SourceTarget, source?: NativeCaptureTarget, options?: SoundOptions): string | undefined {
    const ownId = this.screenFor(target)?.id;
    const scope = this.soundScope(source, options);
    for (const screen of this.screens.values())
      if (screen.id !== ownId && screen.soundScope === scope) return screen.id;
    for (const selection of this.selections.values())
      if (selection.screenId !== ownId && selection.soundScope === scope) return selection.screenId;
  }

  reserveNativeSound(selection: SourceSelection, native: NativeCaptureSelection): void {
    if (!native.audio) return;
    if (this.soundCarrier(selection.target, native.target, native)) throw new Error("source_audio_unavailable");
    selection.soundScope = this.soundScope(native.target, native);
    this.changed();
  }

  beginScreenCommit(selection: SourceSelection, screenId?: string): void {
    if (screenId !== undefined) selection.screenId = screenId;
    selection.committing = true;
    this.changed();
  }

  commitExternalScreen(share: ScreenShare, selection: SourceSelection, codec: BrowserVideoCodec): void {
    this.applyScreenSelection(share, selection, { kind: "screen", id: share.id });
    share.native = undefined;
    share.paused = undefined;
    share.codec = automaticVideoCodecPreference(codec);
    if (share.browser) this.detachBrowser(share.id, share.browser);
  }

  commitNativeScreen(share: ScreenShare, selection: SourceSelection, native: NativeCaptureSelection, codec: BrowserVideoCodec, mode: BrowserVideoCodecMode): void {
    share.native = native;
    share.codecMode = mode;
    this.applyScreenSelection(share, selection);
    share.paused = undefined;
    share.codec = pagePicksFloor(share.codecMode) ? automaticVideoCodecPreference(codec, share.codecMode) : manualVideoCodecPreference(codec);
    if (share.browser) this.detachBrowser(share.id, share.browser);
  }

  applyScreenSelection(share: ScreenShare, selection: SourceSelection, armedTarget?: SourceTarget): void {
    this.completeSelection(selection, "selected");
    delete share.previewFailure;
    share.soundScope = selection.soundScope;
    if (armedTarget) share.armedTarget = armedTarget;
    else delete share.armedTarget;
  }

  async acquireBrowser({ selection, share, current }: ScreenSelection, source: BrowserCaptureSource, deviceId = ""): Promise<BrowserCaptureCandidate> {
    selection.controller.signal.throwIfAborted();
    let context = share.browser?.audio?.outputGainAvailable ? null : HostAudio.activate();
    let candidate: MediaStream | undefined;
    let audio: HostAudio | undefined;
    const releaseCandidate = () => {
      delete selection.releaseBrowserCandidate;
      void context?.close().catch(() => {});
      context = null;
      const unownedTracks = audio ? candidate?.getVideoTracks() : candidate?.getTracks();
      audio?.dispose();
      unownedTracks?.forEach(track => track.stop());
      audio = undefined;
      candidate = undefined;
    };
    selection.releaseBrowserCandidate = releaseCandidate;
    try {
      if (source === "browser") { selection.browserCaptureGranted = false; this.changed(); }
      candidate = await captureBrowserSource(share.profile, source, deviceId, selection.controller.signal, !!this.soundCarrier(selection.target));
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const video = candidate.getVideoTracks()[0];
      const metadata = captureSource(video, source === "camera");
      if (!video || video.readyState !== "live") throw new Error("capture_unavailable");
      if (source === "browser" && video.getSettings?.().displaySurface === "monitor" && candidate.getAudioTracks().length) {
        if (this.soundCarrier(selection.target)) {
          for (const track of candidate.getAudioTracks()) { candidate.removeTrack(track); track.stop(); }
        } else selection.soundScope = "system";
      }
      if (source === "browser") {
        selection.browserCaptureGranted = true;
        this.changed();
        if (video.muted) await waitForDisplaySurface(video, selection.controller.signal);
      }
      const available = () => video.readyState === "live" && (source !== "browser" || !video.muted);
      let codec = share.codec;
      let mode = share.codecMode;
      if (isBetterVideoCodec(mode) && !sendableBetterVideoCodecs().includes(mode)) {
        mode = "auto";
        if (codec) codec = automaticVideoCodecPreference(codec.primary);
      }
      if (!codec) {
        const complete = debugOperation("capture", "codec-selection", { mode });
        try {
          codec = pagePicksFloor(mode)
            ? automaticVideoCodecPreference(await preferredVideoCodecForTrack(video, selection.controller.signal,
              screenContentHint(share.profile.degradationPreference, metadata.kind === "screen")), mode)
            : manualVideoCodecPreference(mode);
          complete("selected", { codec });
        } catch (error) {
          complete(selection.controller.signal.aborted ? "cancelled" : "failed", {}, error);
          throw error;
        }
      }
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      if (!share.browser?.audio?.outputGainAvailable) {
        const mixer = new HostAudio(candidate, source, () => {
          if (share.browser?.audio === mixer) this.changed();
        });
        audio = mixer;
        audio.setVolume(share.volume.muted ? 0 : share.volume.level);
        candidate = audio.start(context);
        context = null;
        if (!audio.outputGainAvailable && audio.sourceAudioAvailable && !share.volume.muted
          && share.volume.level !== 0 && share.volume.level !== 1) throw new Error("source_audio_unavailable");
      }
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      if (!available()) throw new Error("capture_unavailable");
      return { stream: candidate, audio, video, metadata, codec, codecMode: mode, available, take() {
        if (!candidate) throw new DOMException("Capture cancelled", "AbortError");
        candidate = undefined;
        audio = undefined;
        releaseCandidate();
      } };
    } catch (error) {
      releaseCandidate();
      this.failSelection(selection, error);
      this.finishSelection(selection);
      throw error;
    }
  }

  failSelection(selection: SourceSelection, error: unknown): void {
    const cancelled = selection.controller.signal.aborted || error instanceof DOMException && error.name === "AbortError";
    this.completeSelection(selection, cancelled ? "cancelled" : "failed", error);
  }

  completeSelection(selection: SourceSelection, outcome: string, error?: unknown): void {
    const complete = selection.completeDiagnostic;
    delete selection.completeDiagnostic;
    complete?.(outcome, { publicationId: selection.screenId }, error);
  }

  finishSelection(selection: SourceSelection, outcome = "cancelled"): void {
    const current = this.activeSelection(selection);
    if (!current) return;
    this.completeSelection(selection, outcome);
    this.selections.delete(sourceActionKey(this.roomId, selection.target));
    const candidateId = selection.pendingCandidateId;
    delete selection.pendingCandidateId;
    const prepared = selection.prepared;
    delete selection.prepared;
    prepared?.media.close();
    const candidate = current.watchCandidate;
    if (candidateId || prepared?.media.retainedByteSource || (!selection.committing && candidate?.player.media.retainedByteSource))
      void selection.page?.stopMedia(candidateId).catch(() => {});
    selection.controller.abort();
    selection.releaseBrowserCandidate?.();
    current.releasePage?.();
    // An installed player remains addressable for an explicit Room stop while its request unwinds.
    if (candidate && this.players.get(candidate.id) !== candidate.player && !candidate.player.signal.aborted)
      candidate.player.close();
    if (selection.screenId) this.forgetInactiveScreen(selection.screenId);
  }

  forgetInactiveScreen(id: string): void {
    if (!this.selectionFor({ kind: "screen", id }) && !this.screens.get(id)?.browser && !this.capture.app()?.screens.has(id)) this.screens.delete(id);
  }

  restoreScreen(share: ScreenShare): void {
    this.screens.set(share.id, share);
    this.nextOrder = Math.max(this.nextOrder, share.order);
  }

  screenRemoved(id: string): void { if (!this.screens.get(id)?.browser) this.screens.delete(id); }

  watchPreview(target: SourceTarget): SourceSelection["prepared"] {
    const selection = this.selections.get(sourceActionKey(this.roomId, target));
    return selection?.prepared ?? selection?.watchCandidate?.preview;
  }

  adoptHostWatch(selection: SourceSelection, id: string, player: WatchPlayer): HostWatchCandidate {
    const current = this.activeSelection(selection);
    if (!current) {
      player.close();
      throw new DOMException("Cancelled", "AbortError");
    }
    const preview = selection.prepared?.media === player.media ? selection.prepared : undefined;
    if (preview) delete selection.prepared;
    const candidate = { selection, id, player, preview };
    current.watchCandidate = candidate;
    return candidate;
  }

  installHostWatch(candidate: HostWatchCandidate): void {
    const { selection, id, player } = candidate;
    if (!this.owningSelection(candidate) || player.signal.aborted)
      throw new DOMException("Cancelled", "AbortError");
    this.useWatch(id, player, selection.order);
    selection.committing = true;
  }

  confirmHostWatch(candidate: HostWatchCandidate): void {
    const { id, player } = candidate;
    if (!this.owningSelection(candidate) || this.players.get(id) !== player || player.signal.aborted)
      throw new DOMException("Cancelled", "AbortError");
    // Keep the preview projected until the operation finishes moving its presentation into the stage.
    player.mode = "direct";
    this.completeSelection(candidate.selection, "selected");
  }

  async releaseHostWatch(candidate: HostWatchCandidate, retry: boolean): Promise<void> {
    const { selection, id, player } = candidate;
    const current = this.owningSelection(candidate);
    if (this.players.get(id) === player) this.retireWatch(id, "start-cancelled");
    else if (!player.signal.aborted) player.close();
    if (!current) return;
    if (!retry || !selection.page) {
      this.finishSelection(selection);
      return;
    }
    delete current.watchCandidate;
    if (player.media.retainedByteSource) {
      await selection.page.stopMedia(selection.pendingCandidateId).catch(() => {});
      if (this.current(selection)) await selection.discovery?.refresh({ includeIndexed: true }).catch(() => {});
    } else if (this.current(selection)) {
      void selection.discovery?.ensureIndexed().catch(() => {});
    }
    if (this.current(selection)) {
      selection.committing = false;
      this.changed();
    }
  }

  private owningSelection(candidate: HostWatchCandidate): ActiveSourceSelection | undefined {
    const current = this.activeSelection(candidate.selection);
    return current?.watchCandidate === candidate ? current : undefined;
  }

  private activeSelection(selection: SourceSelection): ActiveSourceSelection | undefined {
    const current = this.selections.get(sourceActionKey(this.roomId, selection.target));
    return current === selection ? current : undefined;
  }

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
    if (player) {
      this.watchReadmissions.get(player)?.lifetime.abort();
      this.watchReadmissions.delete(player);
      delete player.forwarding.desired;
    }
    if (player?.owner && reason) {
      const pageId = player.media.page?.id;
      debugEvent("channel", "watch-owner-retired", { activityId: id, reason, ...(pageId && { pageId }) });
    }
    this.players.delete(id);
    player?.close();
  }

  reconcileWatches(state: ChannelSnapshot, previous: ChannelSnapshot | undefined,
    restoring: boolean): void {
    const room = state.channel.rooms.find(room => room.id === this.roomId);
    const available = !!room && can(room, "read") && room.available;
    for (const [id] of this.preparations) {
      if (!available || !state.watchActivities.some(activity => activity.id === id)) this.retireCandidate(id);
    }
    for (const [id, player] of this.players) {
      if (this.watchReadmissions.has(player)) continue;
      const activity = state.watchActivities.find(value => value.id === id);
      const previousActivity = previous?.watchActivities.find(value => value.id === id);
      if (!can(room, "read") || (!activity && (!available || previousActivity || ![...this.selections.values()].some(selection => selection.watchCandidate?.player === player)))) {
        this.retireWatch(id, "activity-removed");
      } else if (!player.owner && (!restoring || player.signal.aborted) && !state.watchSubscriptions.some(value => value.id === id)
        && previous?.watchSubscriptions.some(value => value.id === id)) this.retireWatch(id);
      else if (activity) {
        const previousSource = previousActivity?.byteSource;
        const nextSource = activity.byteSource;
        if (player.mode === "peer" && previousSource && !sameWatchByteSource(previousSource, nextSource)) {
          // Participation remains while this byte source and its reader retire.
          player.failMedia(new Error(nextSource ? "watch_source_changed" : "watch_source_unavailable"));
          player.close();
        } else player.update(activity.playback);
      }
    }
  }

  watchId(player: WatchPlayer): string | undefined {
    return [...this.players].find(([, candidate]) => candidate === player)?.[0];
  }

  watchReadmission(player: WatchPlayer) { return this.watchReadmissions.get(player); }

  confirmWatchReadmission(player: WatchPlayer, id: string): void {
    if (this.watchReadmissions.get(player)?.id === id) this.watchReadmissions.delete(player);
  }

  keepBrowserCaptures(snapshot: ChannelSnapshot | undefined, sessionId: string): void {
    const publications = snapshot?.publications ?? [];
    for (const selection of this.selections.values()) this.finishSelection(selection);
    for (const id of this.preparations.keys()) this.retireCandidate(id);
    for (const [id, player] of [...this.players]) {
      const pending = this.watchReadmissions.get(player);
      const previous = snapshot?.watchActivities.find(activity => activity.id === id && activity.roomId === this.roomId
        && activity.sessionId === sessionId) ?? pending?.previous;
      if (!player.owner || !player.mode || player.signal.aborted || !previous) {
        this.retireWatch(id, "session-released");
        continue;
      }
      pending?.lifetime.abort();
      player.activate(null);
      this.players.delete(id);
      const nextId = crypto.randomUUID();
      this.players.set(nextId, player);
      this.watchReadmissions.set(player, { id: nextId, previous, lifetime: new AbortController() });
    }
    for (const [id, share] of [...this.screens]) {
      const old = share.browser;
      if (!old) { this.screens.delete(id); continue; }
      if ((!old.admitted && !old.readmission) || old.stream.getVideoTracks()[0]?.readyState !== "live") {
        this.detachBrowser(id, old);
        this.screens.delete(id);
        continue;
      }
      delete share.browser;
      old.readmission?.abort();
      old.unobserve?.();
      this.capture.media.takeLocal(id);
      this.screens.delete(id);
      const nextId = crypto.randomUUID();
      const previous = publications.find(publication => publication.kind === "screen" && publication.id === id
        && publication.roomId === this.roomId && publication.sessionId === sessionId);
      const readmissionSettings = old.readmissionSettings ?? (previous?.kind === "screen"
        ? { title: previous.title, directLimit: previous.directLimit } : undefined);
      const previousId = old.admitted || previous ? id : old.previousId;
      const browser = { ...old, admitted: false, readmission: new AbortController(), readmissionSettings, previousId };
      const next = { ...share, id: nextId, browser, armedTarget: undefined, qualityEdit: undefined,
        audioChange: undefined, requestedAudioBitrate: undefined, microphoneChange: undefined };
      this.screens.set(nextId, next);
      this.observeBrowser(next, browser);
    }
  }

  async readmitBrowserCaptures(admit: (signal: AbortSignal, attempt: (current: () => boolean) => Promise<void>) => Promise<void>, confirmed: (id: string) => boolean, failure: (error: unknown) => void): Promise<void> {
    await Promise.all([...this.screens.values()].map(async share => {
      const record = share.browser;
      if (!record?.readmission) return;
      const signal = record.readmission.signal;
      try {
        await admit(signal, async current => {
          this.capture.media.setLocal(share.id, record.stream, share.profile, share.codec, share.paused);
          if (!confirmed(share.id)) await this.capture.request({ type: "publish", publication: { id: share.id, roomId: this.roomId, kind: "screen",
            ...(record.previousId ? { previousId: record.previousId } : {}),
            source: record.source ?? captureSource(record.stream.getVideoTracks()[0], record.camera), videoSettings: screenVideoSettings(share.profile) } }, signal);
          signal.throwIfAborted();
          if (!current()) return;
          if (share.paused) await this.capture.request({ type: "set_paused", publicationId: share.id, paused: true }, signal);
          const settings = record.readmissionSettings;
          if (!current()) return;
          if (settings?.directLimit !== undefined)
            await this.capture.request({ type: "set_screen_direct_limit", publicationId: share.id, limit: settings.directLimit }, signal);
          if (!current()) return;
          if (settings?.title != null)
            await this.capture.request({ type: "set_title", publicationId: share.id, title: settings.title }, signal);
        });
        signal.throwIfAborted();
        record.admitted = true;
        delete record.readmission;
        delete record.readmissionSettings;
        delete record.previousId;
      } catch (error) {
        if (share.browser === record) {
          void this.capture.retire(share.id, record).catch(() => {});
          failure(error);
        }
      }
      this.changed();
    }));
  }

  close(): void {
    for (const selection of this.selections.values()) this.finishSelection(selection);
    for (const share of this.screens.values()) if (share.browser) this.detachBrowser(share.id, share.browser);
    this.screens.clear();
    for (const id of this.preparations.keys()) this.retireCandidate(id);
    for (const id of this.players.keys()) this.retireWatch(id, "session-released");
  }
}
