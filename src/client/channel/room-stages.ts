import { diagnosticCaptureSettings, type QualityProfile } from "../media/quality";
import type { ChannelApp } from "./app-link";
import type { ChannelMedia } from "./media";
import { can, readableRoom, type ChannelRequest, type ChannelSnapshot } from "./protocol";
import { listedRoom } from "./routing-snapshot";
import { browserSource, Stage, type BrowserPublication } from "./stage";
import type { ChannelView, SourceTarget } from "./types";
import type { WatchPlayer } from "./watch-playback";

/** What the stages use from the session, which keeps the view, the App link, the media engine and the publications. */
export interface RoomStagesPort {
  view(): ChannelView;
  snapshot(): ChannelSnapshot | undefined;
  socket(): WebSocket | null;
  app(): ChannelApp | undefined;
  media(): ChannelMedia;
  request: ChannelRequest;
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

  /** A view can retain a returning share. Only the writer's snapshot establishes ownership. */
  private ownedScreen(roomId: string, id: string) {
    const { connection, sessionId } = this.session.view();
    const state = this.session.snapshot(), room = listedRoom(state, roomId), socket = this.session.socket();
    if (connection !== "connected" || socket?.readyState !== WebSocket.OPEN ||
      !sessionId || !state || !room?.available || room.unanswered || !room.delivery || !can(room, "read")) return;
    const screen = state.publications.find(p => p.id === id && p.roomId === roomId && p.sessionId === sessionId);
    if (screen?.kind !== "screen" || !screen.videoSettings) return;
    return { socket, bindingId: room.delivery.bindingId, source: screen.source, videoSettings: screen.videoSettings };
  }

  stage(roomId: string): Stage {
    let stage = this.stages.get(roomId);
    if (!stage) {
      stage = new Stage(roomId, () => this.session.changed(), {
        app: () => this.session.app(), media: this.session.media(),
        ownedScreen: id => this.ownedScreen(roomId, id),
        request: this.session.request,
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
  /** A Stop already dispatched by the old row still belongs to its capture until admission finishes. */
  screenToStop(id: string): string {
    if (this.screenStage(id)) return id;
    for (const stage of this.stages.values()) for (const share of stage.screens.values()) {
      if (share.browser?.readmission && share.browser.previousId === id) return share.id;
    }
    return id;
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

  screenDefaults(profile = this.session.view().quality) {
    return { profile, codecMode: this.session.view().videoCodecMode, encodingExecution: this.session.view().encodingExecution };
  }

  forgetInactiveScreen(publicationId: string): void {
    for (const stage of this.stages.values()) stage.forgetInactiveScreen(publicationId);
  }

  forgetEnded(roomId: string): void {
    const stage = this.stages.get(roomId);
    if (stage) stage.shareEnded = false;
  }

  sourceSelectionCommitting = (roomId: string, target: SourceTarget): boolean => this.stages.get(roomId)?.sourceSelection(target)?.committing ?? false;
  browserCapturePreparation = (roomId: string, target: SourceTarget) => this.stages.get(roomId)?.browserCapturePreparation(target);
  cancelScreenSelection = (roomId: string, target: SourceTarget): Promise<void> =>
    this.stages.get(roomId)?.cancelScreenSelection(target) ?? Promise.resolve();

  reconcileAvailability(state: ChannelSnapshot): void {
    for (const [roomId, stage] of this.stages) {
      stage.updateAvailability(!!readableRoom(state.channel.rooms, roomId)?.available);
      if (stage.empty && !stage.shareEnded && !state.channel.rooms.some(room => room.id === roomId)) this.stages.delete(roomId);
    }
  }

  reconcileBrowsers(publications: ChannelSnapshot["publications"]): void {
    for (const stage of this.stages.values()) stage.reconcileBrowsers(publications);
  }

  reconcileWatches(...state: Parameters<Stage["reconcileWatches"]>): void {
    for (const stage of this.stages.values()) stage.reconcileWatches(...state);
  }

  retireJoiningCandidates(): void {
    for (const stage of this.stages.values()) stage.retireJoiningCandidates();
  }

  readmit(admit: (roomId: string, signal: AbortSignal, attempt: (current: () => boolean) => Promise<void>) => Promise<void>,
    retained: (roomId: string, id: string) => boolean, failure: (error: unknown) => void, rooms?: ReadonlySet<string>): void {
    for (const stage of this.inRooms(rooms)) {
      void stage.readmitBrowserCaptures((signal, attempt) => admit(stage.roomId, signal, attempt),
        id => retained(stage.roomId, id), failure);
    }
  }

  keep(previous: ChannelSnapshot | undefined, sessionId: string, rooms?: ReadonlySet<string>): void {
    for (const stage of this.inRooms(rooms)) stage.keepBrowserCaptures(previous, sessionId, !!rooms);
  }

  private inRooms(rooms?: ReadonlySet<string>): Stage[] {
    return [...this.stages.values()].filter(stage => !rooms || rooms.has(stage.roomId));
  }

  close(): void {
    for (const stage of this.stages.values()) stage.close();
    this.stages.clear();
  }

  /** The stages' part of the view: whether a browser capture is live, the screens they own and their edits in flight. */
  viewSlice() {
    let browserScreenActive = false;
    const recoveringShares: NonNullable<ChannelView["recoveringShares"]>[number][] = [];
    const endedShareRooms = new Set([...this.stages.values()].flatMap(stage => stage.shareEnded ? stage.roomId : []));
    const ownedScreens: string[] = [], pending: string[] = [];
    for (const stage of this.stages.values()) for (const share of stage.screens.values()) {
      ownedScreens.push(share.id);
      const capture = share.browser;
      if (capture && (capture.admitted || capture.readmission) && capture.stream.getVideoTracks()[0]?.readyState === "live") {
        browserScreenActive = true;
        if (capture.readmission && !capture.readmission.signal.aborted) recoveringShares.push({ kind: "screen", id: share.id,
          roomId: stage.roomId, userId: this.session.view().self?.id ?? "", source: browserSource(capture),
          title: capture.readmissionSettings?.title ?? null, stream: capture.stream });
      }
      if (share.audioChange) pending.push(`source-audio:${share.id}`);
      if (share.microphoneChange?.current()) pending.push(`source-microphone:${share.id}`);
      if (share.qualityEdit?.current()) pending.push(`quality:${share.id}`);
    }
    return { browserScreenActive, ownedScreens, recoveringShares, endedShareRooms, pending };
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
