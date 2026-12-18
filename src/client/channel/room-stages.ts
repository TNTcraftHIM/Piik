import { diagnosticCaptureSettings, type QualityProfile } from "../media/quality";
import type { ChannelApp } from "./app-link";
import type { ChannelMedia } from "./media";
import { can, type ChannelCommand, type ChannelSnapshot } from "./protocol";
import { Stage, type BrowserPublication, type SourceSelection } from "./stage";
import type { ChannelView, SourceTarget } from "./types";
import type { WatchPlayer } from "./watch-playback";

/** What the stages use from the session, which keeps the view, the App link, the media engine and the publications. */
export interface RoomStagesPort {
  view(): ChannelView;
  app(): ChannelApp | undefined;
  media(): ChannelMedia;
  request(command: ChannelCommand, signal: AbortSignal | undefined, roomId: string): Promise<void>;
  /** A screen's accepted quality edit becomes the preference for later captures. */
  remember(edit: { picture: QualityProfile } | { audioBitrate: number }): void;
  retire(id: string, expected: BrowserPublication, roomId: string): Promise<void>;
  /** A stage changed, so the view must show it. */
  changed(): void;
}

/**
 * The local stage of each room this page selects, shares or watches in. It creates a room's stage on first
 * use and drops it once it is empty and its room is gone; the session's release closes every stage or, when
 * the next session is readmitted, keeps their browser captures for it.
 */
export class RoomStages {
  private readonly stages = new Map<string, Stage>();

  constructor(private readonly session: RoomStagesPort) {}

  stage(roomId: string): Stage {
    let stage = this.stages.get(roomId);
    if (!stage) {
      stage = new Stage(roomId, () => this.session.changed(), {
        app: () => this.session.app(), media: this.session.media(),
        request: (command, signal) => this.session.request(command, signal, roomId),
        remember: edit => this.session.remember(edit),
        retire: (id, expected) => this.session.retire(id, expected, roomId),
      });
      this.stages.set(roomId, stage);
    }
    return stage;
  }
  get(roomId: string): Stage | undefined { return this.stages.get(roomId); }
  values(): IterableIterator<Stage> { return this.stages.values(); }
  screenStage(id: string): Stage | undefined {
    for (const stage of this.stages.values()) if (stage.screens.has(id)) return stage;
    return undefined;
  }
  watchStage(id: string): Stage | undefined {
    for (const stage of this.stages.values()) if (stage.watch(id) || stage.candidate(id)) return stage;
    return undefined;
  }
  player(id: string): WatchPlayer | undefined { return this.watchStage(id)?.watch(id); }
  pendingPlayer(id: string): WatchPlayer | undefined { return this.watchStage(id)?.candidate(id); }
  *players(): IterableIterator<[string, WatchPlayer]> {
    for (const stage of this.stages.values()) yield* stage.watches();
  }
  shareTargets = (roomId: string): SourceTarget[] => this.stages.get(roomId)?.shareTargets() ?? [];

  finishSelection(roomId: string, selection: SourceSelection): void {
    this.stages.get(roomId)?.finishSelection(selection);
  }

  screenDefaults(profile = this.session.view().quality) {
    return { profile, codecMode: this.session.view().videoCodecMode, encodingExecution: this.session.view().encodingExecution };
  }

  forgetInactiveScreen(publicationId: string): void {
    for (const stage of this.stages.values()) stage.forgetInactiveScreen(publicationId);
  }

  sourceSelectionCommitting = (roomId: string, target: SourceTarget): boolean => this.stages.get(roomId)?.sourceSelection(target)?.committing ?? false;
  browserCapturePreparation = (roomId: string, target: SourceTarget) => this.stages.get(roomId)?.browserCapturePreparation(target);
  cancelScreenSelection = (roomId: string, target: SourceTarget): Promise<void> =>
    this.stages.get(roomId)?.cancelScreenSelection(target) ?? Promise.resolve();

  reconcileAvailability(state: ChannelSnapshot): void {
    for (const [roomId, stage] of this.stages) {
      stage.updateAvailability(state.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.available));
      if (stage.empty && !state.channel.rooms.some(room => room.id === roomId)) this.stages.delete(roomId);
    }
  }

  reconcileBrowsers(publications: ChannelSnapshot["publications"]): void {
    for (const stage of this.stages.values()) stage.reconcileBrowsers(publications);
  }

  reconcileWatches(state: ChannelSnapshot, previous: ChannelSnapshot | undefined, restoring: boolean): void {
    for (const stage of this.stages.values()) stage.reconcileWatches(state, previous, restoring);
  }

  retireJoiningCandidates(): void {
    for (const stage of this.stages.values()) stage.retireJoiningCandidates();
  }

  readmit(admit: (roomId: string, signal: AbortSignal, attempt: (current: () => boolean) => Promise<void>) => Promise<void>,
    retained: (roomId: string, id: string) => boolean, failure: (error: unknown) => void): void {
    for (const stage of this.stages.values()) {
      void stage.readmitBrowserCaptures((signal, attempt) => admit(stage.roomId, signal, attempt),
        id => retained(stage.roomId, id), failure);
    }
  }

  keep(previous: ChannelSnapshot | undefined, sessionId: string): void {
    for (const stage of this.stages.values()) stage.keepBrowserCaptures(previous, sessionId);
  }

  close(): void {
    for (const stage of this.stages.values()) stage.close();
    this.stages.clear();
  }

  /** The stages' part of the view: whether a browser capture is live, the screens they own and their edits in flight. */
  viewSlice(): { browserScreenActive: boolean; ownedScreens: string[]; pending: string[] } {
    let browserScreenActive = false;
    const ownedScreens: string[] = [], pending: string[] = [];
    for (const stage of this.stages.values()) for (const share of stage.screens.values()) {
      ownedScreens.push(share.id);
      const capture = share.browser;
      if (capture && (capture.admitted || capture.readmission) && capture.stream.getVideoTracks()[0]?.readyState === "live") browserScreenActive = true;
      if (share.audioChange) pending.push(`source-audio:${share.id}`);
      if (share.microphoneChange?.current()) pending.push(`source-microphone:${share.id}`);
      if (share.qualityEdit?.current()) pending.push(`quality:${share.id}`);
    }
    return { browserScreenActive, ownedScreens, pending };
  }

  /** Each browser capture and its track, for the debug report. */
  diagnosticState() {
    return [...this.stages].flatMap(([roomId, stage]) => [...stage.screens.values()].flatMap(share => {
      const capture = share.browser, track = capture?.stream.getVideoTracks()[0];
      if (!capture || !track) return [];
      return [{ roomId, publicationId: share.id, trackId: track.id, admitted: capture.admitted,
        paused: !track.enabled, muted: track.muted, state: track.readyState,
        initialSettings: capture.initialSettings, settings: diagnosticCaptureSettings(track) }];
    }));
  }
}
