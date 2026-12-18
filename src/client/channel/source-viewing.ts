import { directWatchFormat } from "../../shared/watch-format";
import { anySignal, BrowserUpdateRequired } from "../lib/abort-signal";
import { debugEvent } from "../lib/debug";
import type { ScreenPlaybackError } from "../media/viewer-playback";
import { AppPage, type ChannelApp } from "./app-link";
import type { ByteDelivery } from "./byte-delivery";
import type { ChannelInput } from "./input";
import type { ChannelMedia } from "./media";
import { playerViewing, type ParticipantViewing } from "./presentation";
import { can, type ChannelCommand, type ChannelReply, type ChannelSnapshot, type WatchActivity, type WatchMode, type WatchSource } from "./protocol";
import type { RoomStages } from "./room-stages";
import { canFollowInRoom, SourceFollowing } from "./source-following";
import type { ChannelActions, ChannelView } from "./types";
import { readWatchBytes } from "./watch-bytes";
import { canWatchInBrowser, originalWatchURL, sharedWatchEmbed } from "./watch-embed-source";
import { AppPageMedia, canReceivePeerWatch, createResourceWatchMedia, HTMLVideoMedia, needsPeerWatchProbe, probeWatchHls, type WatchMedia } from "./watch-media";
import { PageSuppliedMedia } from "./watch-page-media";
import { PeerTubeMedia } from "./watch-peertube-media";
import { WatchPlayer, type WatchClockIntent } from "./watch-playback";
import { watchRoutes } from "./watch-plan";
import { YouTubeMedia } from "./watch-youtube-media";

interface ScreenWatch {
  playbackError?: ScreenPlaybackError;
  retry?: { controller: AbortController; available: () => boolean };
  controller: AbortController;
  operation?: Promise<void>;
}

/** The sources a snapshot names for this page to follow next, which it follows once the view shows that snapshot. */
type Successors = Pick<ReturnType<SourceFollowing["observeSnapshot"]>, "nextScreens" | "nextWatches">;

/** What watching uses from the session, which keeps the connection, the App link, the stages, the input, media and delivery engines, the watches this page owns and the view. */
export interface SourceViewingPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  /** The connection now carrying the session: what an older one started leaves the outcome alone. */
  socket(): WebSocket | null;
  app(): ChannelApp | undefined;
  connectApp(signal: AbortSignal): Promise<ChannelApp>;
  stages(): Pick<RoomStages, "stage" | "get" | "watchStage" | "player" | "pendingPlayer" | "players">;
  action<T>(key: string, work: () => Promise<T>, reportError?: boolean): Promise<T>;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  request(command: ChannelCommand, roomId?: string, signal?: AbortSignal, result?: (event: ChannelReply) => void): Promise<void>;
  write(command: ChannelCommand): void;
  input(): Pick<ChannelInput, "close">;
  media(): Pick<ChannelMedia, "screenPresentation" | "receiveStage">;
  /** What a peer route reads the shared media through. */
  delivery(): Pick<ByteDelivery, "read" | "cancel">;
  /** Aborts when the session releases its media. */
  lifetime(): AbortSignal;
  /** Records the App's endpoint as this machine's, so its screens count as local. */
  localEndpoint(app: ChannelApp, sessionId: string): void;
  /** A check that throws once the connection, session, identity or domain it started with changes. */
  context(): () => void;
  /** The screen's room and publication as they are now, and a check that throws once either changes. */
  connectionContext(roomId: string, publicationId: string): { available: () => boolean; current(scope?: "view" | "publication"): void };
  /** Ends the player of a watch on this page, without telling the room. */
  retirePlayer(id: string): void;
  /** Stops this page's own watch for the room. */
  stopOwned(id: string, reason: "media-closed"): Promise<void>;
  /** This page's own watch player publishes its playback from now on. */
  activateOwner(id: string, player: WatchPlayer): void;
  /** This page's own watch declares the byte source its webpage reads. */
  reconcileBytes(id: string, player: WatchPlayer): Promise<void>;
  /** Republishes the local projection of the current state. */
  refreshActivity(): void;
  browseRooms(): void;
  patch(patch: Partial<Pick<ChannelView, "state">>): void;
  /** A watch changed, so the view must show it. */
  changed(): void;
}

/**
 * What this page watches and follows: the screens it subscribes to with the playback error each one shows, the
 * watch activities it joins with the route each one plays by, and the successor the room names for a source it
 * follows. A watch ends when the viewer stops it, when its source leaves the state or stops here, or when the
 * session releases; a readmitted session keeps only the follows the room confirmed.
 */
export class SourceViewing {
  private readonly watching = new Map<string, ScreenWatch>();
  /** How this page follows each watch source or screen it follows, waits to follow or left, by the source's id. */
  private readonly following = new SourceFollowing(
    id => this.watching.has(id), id => !!this.session.stages().player(id), id => !!this.session.stages().pendingPlayer(id),
    (id, sessionId) => this.session.view().sessionId === sessionId || this.session.view().localScreens.has(id),
  );
  private readonly lastWatchViewing = new WeakMap<WatchPlayer, ParticipantViewing | null>();

  constructor(private readonly session: SourceViewingPort) {}

  waitingForScreen = (id: string): boolean => this.following.current(id)?.confirmed?.recovery === "screen";
  screenUnwatchPending = (id: string): boolean => this.session.pending(`watch:${id}`) && !this.watching.has(id)
    && this.following.current(id)?.state === "left";
  receiveStage = (id: string) => this.session.media().receiveStage(id, this.watching.has(id)
    || this.session.view().pending.has(`watch:${id}`) && this.following.current(id)?.state !== "left");

  isWatching(id: string): boolean { return this.watching.has(id); }

  /** Whether a picture retry still runs for this screen while its room and publication stay as they were. */
  retrying(id: string): boolean {
    const retry = this.watching.get(id)?.retry;
    return !!retry && !retry.controller.signal.aborted && retry.available();
  }

  /** Whether this page left the source, which it then does not watch again by itself. */
  left(id: string): boolean { return this.following.current(id)?.state === "left"; }

  /** Whether this page waits to follow a watch activity the room named. */
  waitingFor(id: string): boolean { return !!this.following.waitingFor(id); }

  /** The rooms of the watch activities this page waits to follow, which it keeps reading. */
  *waitingRooms(): Generator<string> {
    for (const [, waiting] of this.following.waitingSources()) yield waiting.roomId;
  }

  /** Following's part of the view: the sources whose session recovery it waits for and the watch activities it waits to follow. */
  viewSlice() {
    return { recoveringViews: this.following.recoveringViews(), waitingWatchPages: this.following.waitingIds() };
  }

  expireRoomRecovery(ids: ReadonlySet<string>): void { this.following.expireRoomRecovery(ids); }

  playbackError = (id: string): ScreenPlaybackError | undefined => this.watching.get(id)?.playbackError;

  presentation: ChannelActions["screenPresentation"] = (flowId, stream, state, playbackError) => {
    this.session.media().screenPresentation(flowId, stream, state, playbackError === undefined ? undefined : id => {
      const watch = this.watching.get(id);
      if (watch && !watch.retry && !this.session.view().localScreens.has(id)) watch.playbackError = playbackError;
    }, playbackError);
  };

  /** A screen whose picture arrives again, or that this machine captures, has no playback error. */
  clearPlaybackErrors(ids: Iterable<string>): void {
    for (const id of ids) {
      const watch = this.watching.get(id);
      if (watch) delete watch.playbackError;
    }
  }

  watch(publicationId: string, roomId?: string, signal?: AbortSignal): Promise<void> {
    return this.open(publicationId, roomId, signal, false);
  }
  private open(publicationId: string, roomId: string | undefined, signal: AbortSignal | undefined, reportError: boolean): Promise<void> {
    const watch: ScreenWatch = { controller: new AbortController() };
    const operation = this.session.action(`watch:${publicationId}`, async () => {
      const lifetime = anySignal([watch.controller.signal, this.session.lifetime(), ...(signal ? [signal] : [])]);
      lifetime.throwIfAborted();
      this.watching.get(publicationId)?.retry?.controller.abort();
      this.watching.set(publicationId, watch);
      this.following.unleave(publicationId);
      try {
        const app = this.session.app();
        const publication = this.session.view().state?.publications.find(value => value.id === publicationId);
        const remote = publication && this.session.view().self && publication.userId !== this.session.view().self!.id;
        // Resolve an own App source before posting its preview subscription.
        if (app?.connected && !remote && !this.session.view().localScreens.has(publicationId)) {
          const endpoint = await app.localEndpoint(lifetime).catch(error => {
            if (this.session.app() === app && app.connected) throw error;
          });
          lifetime.throwIfAborted();
          if (endpoint) this.session.localEndpoint(app, endpoint);
          if (this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
        }
        await this.session.request({ type: "subscribe", publicationId, enabled: true }, roomId, lifetime);
        if (signal?.aborted || this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
      } catch (error) {
        if (this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
        if (!signal?.aborted && error instanceof Error && error.message === "disconnected") return;
        this.retire(publicationId);
        this.session.refreshActivity();
        if (signal?.aborted) throw new DOMException("Capture cancelled", "AbortError");
        throw error;
      }
    }, reportError);
    watch.operation = operation;
    return operation.finally(() => { watch.operation = undefined; });
  }
  retire(publicationId: string): void {
    this.session.input().close(publicationId);
    const watch = this.watching.get(publicationId);
    watch?.retry?.controller.abort();
    watch?.controller.abort();
    this.watching.delete(publicationId);
  }
  unwatch = async (publicationId: string): Promise<void> => {
    const watch = this.watching.get(publicationId);
    const intent = this.following.current(publicationId);
    const roomId = this.session.view().state?.publications.find(value => value.id === publicationId)?.roomId ?? intent?.roomId;
    const recovering = intent?.confirmed?.recovery;
    if (roomId) this.following.leave(publicationId, roomId);
    if (watch?.operation) {
      this.retire(publicationId);
      await watch.operation.catch(() => {});
    }
    return this.session.action(`watch:${publicationId}`, async () => {
      this.retire(publicationId);
      this.session.refreshActivity();
      if (this.session.view().connection === "connected" && (!recovering || this.session.snapshot()?.subscriptions.includes(publicationId)))
        await this.session.request({ type: "subscribe", publicationId, enabled: false });
    }, false);
  };
  retryPicture = (publicationId: string): Promise<void> => this.session.action(`retry-picture:${publicationId}`, async () => {
    const current = this.session.context();
    const publication = this.session.view().state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    const watch = this.watching.get(publicationId);
    if (!publication || !watch || this.session.view().localScreens.has(publicationId)) throw new Error("publication_unavailable");
    if (watch.operation) throw new Error("operation_pending");
    const context = this.session.connectionContext(publication.roomId, publicationId);
    const controller = new AbortController();
    watch.retry = { controller, available: context.available };
    if (watch.playbackError !== undefined) {
      delete watch.playbackError;
      this.session.changed();
    }
    const check = () => { controller.signal.throwIfAborted(); current(); context.current("publication"); };
    this.session.input().close(publicationId);
    let withdrawn = false;
    try {
      await this.session.request({ type: "subscribe", publicationId, enabled: false }, publication.roomId, controller.signal);
      withdrawn = true;
      check();
      await this.session.request({ type: "subscribe", publicationId, enabled: true }, publication.roomId, controller.signal);
      check();
    } catch (error) {
      controller.signal.throwIfAborted();
      if (withdrawn && this.watching.get(publicationId) === watch) {
        this.retire(publicationId);
        this.session.refreshActivity();
      }
      throw error;
    } finally {
      delete watch.retry;
      this.session.browseRooms();
    }
  }, false);

  /** A resumed connection drops the screen subscriptions this page no longer watches and renews the watches it lost. */
  resumed(state: ChannelSnapshot): void {
    for (const id of state.subscriptions) {
      if (state.publications.some(publication => publication.id === id && publication.kind === "screen") && !this.watching.has(id)) {
        this.session.write({ type: "subscribe", publicationId: id, enabled: false });
      }
    }
    for (const id of this.watching.keys()) {
      if (!state.subscriptions.includes(id) && !this.session.pending(`watch:${id}`)) void this.open(id, undefined, undefined, true).catch(() => {});
    }
  }

  withdrawUnplayed(state: ChannelSnapshot, previous: ChannelSnapshot | undefined, restoring: boolean, sessionId: string): void {
    const previousRooms = previous?.channel.rooms;
    // A room writer can resume while this endpoint's channel socket stays connected.
    for (const activity of state.watchActivities) {
      if (this.session.stages().player(activity.id) || this.following.waitingFor(activity.id)) continue;
      const room = state.channel.rooms.find(room => room.id === activity.roomId);
      if (!room?.available || !can(room, "read")) continue;
      const recovering = restoring || previousRooms?.some(prior => prior.id === room.id && !prior.available);
      if (activity.sessionId === sessionId) {
        // A remote writer may first project the disconnected page's submitted Start after Welcome.
        if (recovering || !previous?.watchActivities.some(prior => prior.roomId === room.id && prior.id === activity.id))
          this.session.write({ type: "stop_watch", roomId: room.id, id: activity.id });
      } else if (recovering && state.watchSubscriptions.some(value => value.id === activity.id))
        this.session.write({ type: "join_watch", roomId: room.id, id: activity.id, mode: null });
    }
  }

  /**
   * Takes in a new authority snapshot: what this page follows, the successors it declined while offline and the
   * screen watches the snapshot ends. The successors it names are followed once the view shows the snapshot.
   */
  update(state: ChannelSnapshot, previous: ChannelSnapshot | undefined, restoring: boolean): Successors {
    const canFollow = (roomId: string) => canFollowInRoom(state, roomId);
    const { nextScreens, nextWatches, declined } = this.following.observeSnapshot(state, previous);
    if (restoring) {
      // A leave made offline never reached the room, which still names the successor.
      for (const next of state.watchActivities) {
        if (next.predecessor && canFollow(next.roomId) && declined(next)) this.session.write({ type: "join_watch", roomId: next.roomId, id: next.id, mode: null });
      }
      for (const next of state.publications) {
        if (next.kind === "screen" && next.predecessor && canFollow(next.roomId) && declined(next)) this.session.write({ type: "subscribe", publicationId: next.id, enabled: false });
      }
    }
    const previousRooms = previous?.channel.rooms;
    for (const [id, watch] of this.watching) {
      const publication = state.publications.find(value => value.id === id);
      // An App preview can subscribe before its first publication snapshot.
      if (!publication && (previous?.publications.some(value => value.id === id) || !this.session.pending(`watch:${id}`))) this.retire(id);
      if (watch.playbackError !== undefined) {
        const before = previous?.publications.find(value => value.id === id);
        const room = state.channel.rooms.find(value => value.id === publication?.roomId);
        if (!state.subscriptions.includes(id) || publication?.kind !== "screen" || before?.kind !== "screen"
          || !room || !can(room, "read") || !room.available || room.delivery?.bindingId !== previousRooms?.find(value => value.id === room.id)?.delivery?.bindingId
          || publication.sessionId !== before.sessionId || publication.source.kind !== before.source.kind || publication.source.name !== before.source.name) {
          delete watch.playbackError;
        }
      }
    }
    return { nextScreens, nextWatches };
  }

  /** Follows what the snapshot named and moves a player whose route failed to its next one, once the view shows the snapshot. */
  follow(state: ChannelSnapshot, previous: ChannelSnapshot | undefined, restoring: boolean, { nextScreens, nextWatches }: Successors): void {
    for (const [id, waiting] of this.following.waitingSources()) {
      const next = state.watchActivities.find(activity => activity.id === id);
      const joined = state.watchSubscriptions.some(sub => sub.id === id);
      const player = this.session.stages().player(id);
      if (this.following.settleWait(id, waiting, { present: !!next, joined, playing: !!player }, state, previous) || !next) {
        this.session.changed();
        continue;
      }
      if (nextWatches.includes(next) || restoring && !player && (waiting.browser || !joined)) {
        const socket = this.session.socket();
        const opening = waiting.browser ? this.openWatchVideo(id, waiting.preference, true) : this.session.request({ type: "join_watch", roomId: waiting.roomId, id, mode: "direct" }, waiting.roomId);
        void opening.catch(error => {
          // The activity is gone: nothing to decline, and this record keeps the receiving method for the successor the room names next.
          if (error instanceof Error && error.message === "watch_unavailable") return;
          if (this.session.socket() === socket && this.following.current(id) === waiting) {
            this.declineSuccessor(waiting.roomId, { kind: "watch", id }, error instanceof Error && error.message === "room_busy");
            this.session.changed();
          }
        });
      }
      if (waiting.browser || !joined || !next.byteSource || player || this.session.stages().pendingPlayer(id)) continue;
      const before = previous?.watchActivities.find(activity => activity.id === id);
      if (before?.byteSource && previous?.watchSubscriptions.some(sub => sub.id === id)) continue;
      if (waiting.priorMode === "peer" || !(this.session.view().pagePlayer && originalWatchURL(next.source)) || next.playback.timeline === "program") {
        if (waiting.preference === "peer") void this.openWatchVideo(id, "peer", true).catch(() => {});
        else void this.session.action(`watch-video:${id}`,
          () => this.joinWatchRoute(id, "peer", false, () => this.following.takeRoute(id, waiting.roomId, "peer"))).catch(() => {});
      }
    }
    for (const [id, follow] of this.following.entries()) {
      const player = this.session.stages().player(id);
      if (player) { if (follow.routes) void this.followWatchFailure(id, player); }
      else this.following.retireIfGone(id, state);
    }
    for (const next of nextScreens) {
      const socket = this.session.socket();
      void this.open(next.id, next.roomId, undefined, true).catch(() => {
        if (this.session.socket() === socket && !this.watching.has(next.id)) this.declineSuccessor(next.roomId, { kind: "screen", id: next.id });
      });
    }
  }

  private reportWatchViewing(id: string, player: WatchPlayer): void {
    if (player.owner || !player.mode || player.signal.aborted || !this.lastWatchViewing.has(player)
      || this.session.stages().player(id) !== player || this.session.view().connection !== "connected"
      || this.session.stages().get(player.roomId)?.hasJoiningCandidate(id)) return;
    const state = playerViewing(player);
    if (state === this.lastWatchViewing.get(player)) return;
    this.session.write({ type: "report_watch_viewing", roomId: player.roomId, id, mode: player.mode, state });
    this.lastWatchViewing.set(player, state);
  }
  private async joinWatchAndSyncClock(id: string, player: WatchPlayer, mode: WatchMode, clockIntent: WatchClockIntent = "join"): Promise<void> {
    player.mode = mode;
    this.following.unleave(id);
    const start = performance.now();
    await this.session.request({ type: "join_watch", roomId: player.roomId, id, mode }, player.roomId, player.signal, event => {
      if (!player.signal.aborted && event.type === "watch_ready") player.calibrate(event.serverTime, start, performance.now(), clockIntent);
    });
    player.signal.throwIfAborted();
    this.lastWatchViewing.set(player, null);
    this.reportWatchViewing(id, player);
  }
  resumeWatches = async (clockIntent: WatchClockIntent = "join"): Promise<void> => {
    if (this.session.view().connection !== "connected") return;
    await Promise.all([...this.session.stages().players()].map(async ([id, player]) => {
      // Once the candidate requests its mode, it owns the subscription until commit or cancellation.
      if (player.mode === null || player.signal.aborted || this.session.stages().get(player.roomId)?.watchReadmission(player)
        || this.session.stages().get(player.roomId)?.hasJoiningCandidate(id)
        || this.following.waitingFor(id)?.browser && this.session.pending(`watch-video:${id}`)) return;
      try {
        await this.joinWatchAndSyncClock(id, player, player.mode, clockIntent);
        if (player.owner && this.session.stages().player(id) === player) await this.session.reconcileBytes(id, player);
        if (player.owner && this.session.stages().player(id) === player) await player.publish(true);
      }
      catch { /* Session recovery owns disconnection and authority retirement. */ }
    }));
  };
  makeWatchPlayer(id: string, roomId: string, owner: boolean, media: WatchMedia,
    sourceKind: WatchSource["kind"], mode: WatchMode): WatchPlayer {
    const player = new WatchPlayer(roomId, owner, media, () => { this.session.changed(); this.reportWatchViewing(id, player); void this.followWatchFailure(id, player); }, () => {
      const current = owner ? this.session.stages().get(roomId)?.watchId(player) : id;
      if (current && this.session.stages().player(current) === player)
        void (owner ? this.session.stopOwned(current, "media-closed") : this.leaveWatchResource(current)).catch(() => {});
      else if (this.session.stages().pendingPlayer(id) === player) this.cancelWatchPage(id);
    }, { activityId: id, sourceKind, route: media instanceof AppPageMedia ? "original-page"
      : media instanceof PageSuppliedMedia ? "app-resource" : mode });
    return player;
  }
  focus = async (id: string): Promise<void> => {
    const player = this.session.stages().player(id), page = player?.media.page;
    if (player?.presentation.kind === "external" && page instanceof AppPage) await page.showInWindow();
    else await page?.focus();
  };
  private retirePendingWatchPlayer(id: string): WatchPlayer | undefined { return this.session.stages().watchStage(id)?.retireCandidate(id); }
  cancelWatchPage = (id: string): void => {
    if (this.session.stages().player(id) === this.session.stages().pendingPlayer(id)) return;
    const candidate = this.retirePendingWatchPlayer(id);
    if (!candidate?.mode || this.session.view().connection !== "connected") return;
    const current = this.session.stages().player(id);
    const mode = current?.mode ?? null;
    void this.session.request({ type: "join_watch", roomId: candidate.roomId, id, mode }).then(() => {
      if (current && this.session.stages().player(id) === current) {
        this.lastWatchViewing.set(current, null);
        this.reportWatchViewing(id, current);
      }
    }).catch(() => {});
  };
  watchEmbedPreparation = (id: string): WatchMedia | undefined => {
    const candidate = this.session.stages().pendingPlayer(id);
    return candidate?.presentation.kind === "embed" ? candidate.media : undefined;
  };
  prepareWatchingPage(id: string): Promise<void> {
    return this.session.action(`watch-video:${id}`, async () => {
      const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
      if (!activity || activity.source.kind !== "website" || activity.sessionId === this.session.view().sessionId) throw new Error("watch_unavailable");
      if (activity.playback.timeline === "program") throw new Error("watch_live_timeline_unsupported");
      const url = originalWatchURL(activity.source);
      if (!url) throw new Error("watch_page_unavailable");

      const media = new AppPageMedia(async signal => {
        const app = await this.session.connectApp(signal);
        signal.throwIfAborted();
        return app.preparePage(url, () => this.session.changed(), signal);
      });
      this.cancelWatchPage(id);
      const player = this.makeWatchPlayer(id, activity.roomId, false, media, activity.source.kind, "direct");
      this.session.stages().stage(player.roomId).prepareWatch(id, player);
      this.session.changed();
      try {
        await media.opening;
        if (this.session.stages().pendingPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
        this.session.changed();
      } catch (error) { if (this.session.stages().pendingPlayer(id) === player) this.cancelWatchPage(id); throw error; }
    }, false);
  }
  selectWatchingPage(id: string, candidateId: string): Promise<void> {
    return this.session.action(`watch-video:${id}`, async () => {
      const player = this.session.stages().pendingPlayer(id), media = player?.media;
      const page = media?.page;
      if (!player || !(media instanceof AppPageMedia) || !(page instanceof AppPage) || !page.candidates.some(value => value.id === candidateId)) throw new Error("watch_page_unavailable");
      try {
        await page.select(candidateId, true);
        player.signal.throwIfAborted();
        media.bindCandidate(candidateId);
        await player.ready();
        await this.joinWatchAndSyncClock(id, player, "direct");
        await player.inheritListening(this.session.stages().player(id));
        const activity = this.session.view().state?.watchActivities.find(activity => activity.id === id);
        if (!activity || this.session.stages().pendingPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
        this.following.preferRoute(id, "direct", player.roomId);
        const waiting = this.following.waitingFor(id);
        if (waiting) this.following.stopWaiting(id, waiting);
        this.session.stages().stage(player.roomId).confirmWatch(id, player);
        this.reportWatchViewing(id, player);
        player.update(activity.playback);
        const state = this.session.view().state, snapshot = this.session.snapshot();
        this.session.patch(state && snapshot
          ? { state: { ...state, ...this.projectWatches(snapshot) } } : {});
        this.session.browseRooms();
      } catch (error) {
        if (this.session.stages().pendingPlayer(id) === player) this.cancelWatchPage(id);
        throw error;
      }
    }, false);
  }
  watchingPage(activityId: string): ReturnType<ChannelActions["watchPage"]> {
    const media = this.session.stages().pendingPlayer(activityId)?.media, page = media?.page;
    return page instanceof AppPage ? { pageId: page.id, url: page.url, candidates: page.candidates, activityId } : undefined;
  }
  async focusWatchingPage(id: string): Promise<void> {
    await (this.session.stages().pendingPlayer(id)?.media.page ?? this.session.stages().player(id)?.media.page)?.focus();
  }
  private async watchRoutesOf(activity: WatchActivity): Promise<WatchMode[]> {
    if (needsPeerWatchProbe(activity.byteSource?.format)) await probeWatchHls();
    return watchRoutes(activity, canReceivePeerWatch, this.session.stages().player(activity.id));
  }
  /** A route that failed gives its place to the next one this endpoint has not taken for the activity. */
  private async followWatchFailure(id: string, player: WatchPlayer): Promise<void> {
    const taken = this.following.current(id)?.routes, key = `watch-video:${id}`;
    const failed = () => !!player.error && player.error !== "watch_update_failed" && player.error !== "watch_live_position_unavailable"
      && this.following.current(id)?.routes === taken && this.session.stages().player(id) === player && !this.session.pending(key);
    if (!taken || player.owner || !failed()) return;
    const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
    const next = activity && (await this.watchRoutesOf(activity).catch(() => [])).find(route => !taken.has(route));
    if (!next || !failed()) return;
    const from = player.mode;
    const successor = await this.session.action(key, () => {
      this.following.triedFallback(taken, next);
      return this.joinWatchRoute(id, next, false);
    }).catch(() => {});
    if (successor && this.session.stages().player(id) === successor && successor !== player) { successor.fallbackFrom = from; this.session.changed(); }
  }
  join = (id: string, mode?: WatchMode): Promise<void> => this.openWatchVideo(id, mode, false);
  private openWatchVideo(id: string, mode: WatchMode | undefined, reportError: boolean): Promise<void> {
    const followFailure = () => {
      const player = this.session.stages().player(id);
      if (player) void this.followWatchFailure(id, player);
    };
    return this.session.action(`watch-video:${id}`, async () => {
      const intent = this.following.current(id), player = this.session.stages().player(id), socket = this.session.socket();
      const check = () => {
        const current = this.following.current(id);
        if (this.session.socket() !== socket || (current?.state === "left" && current !== intent) || this.session.stages().player(id) !== player)
          throw new DOMException("Cancelled", "AbortError");
      };
      debugEvent("watch", "join-requested", { activityId: id, requestedRoute: mode ?? "auto", manual: mode !== undefined });
      if (mode) {
        if (mode === "peer" && this.following.waitingFor(id)?.browser) {
          const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
          const routes = activity && await this.watchRoutesOf(activity);
          check();
          if (!routes?.includes(mode)) throw new Error("watch_source_unavailable");
        }
        await this.joinWatchRoute(id, mode, true);
        return;
      }
      const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
      if (!activity) throw new Error("watch_unavailable");
      // The site's route asks nothing; only without it does what this browser can receive matter.
      // With no route at all, the direct one names what is missing.
      const route = watchRoutes(activity, () => false, this.session.stages().player(id))[0] ?? (await this.watchRoutesOf(activity))[0] ?? "direct";
      check();
      await this.joinWatchRoute(id, route, false, () => this.following.takeRoute(id, activity.roomId, route));
    }, reportError).then(followFailure, error => {
      if (!(error instanceof BrowserUpdateRequired)) followFailure();
      throw error;
    });
  }
  private async joinWatchRoute(id: string, mode: WatchMode, manual: boolean, onAdmitted?: () => void): Promise<WatchPlayer> {
    const current = this.session.stages().player(id);
    if (current?.mode === mode && !current.error && current.presentation.kind !== "external") {
      onAdmitted?.();
      if (manual) {
        await current.ready();
        if (this.session.stages().player(id) === current) this.following.preferRoute(id, mode, current.roomId);
      }
      return current;
    }
    const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
    if (!activity) throw new Error("watch_unavailable");
    debugEvent("watch", "join-route-attempt", { activityId: id, route: mode, manual });
    if (mode === "peer") {
      const source = activity.byteSource;
      if (!source) throw new Error("watch_source_unavailable");
      let receivedBytes = false;
      return this.joinWatchMedia(id, () => createResourceWatchMedia(source, async (resourceId, offset, length, signal) => {
        const result = await readWatchBytes(this.session.delivery(), { roomId: activity.roomId, activityId: id, resourceId }, offset, length, signal);
        if (!receivedBytes && result.bytes.length) {
          receivedBytes = true;
          debugEvent("watch", "first-peer-bytes", { activityId: id });
        }
        return result;
      }, { deadline: "reader", timeline: activity.playback.timeline }), mode, manual, onAdmitted);
    }
    const url = activity.source.kind === "media" ? activity.source.url : activity.source.mediaUrl;
    if (url) {
      return this.joinWatchMedia(id, () => new HTMLVideoMedia(url, activity.source.kind === "media" ? directWatchFormat(new URL(url)) : undefined, activity.playback.timeline),
        mode, manual, onAdmitted);
    }
    const embed = sharedWatchEmbed(activity.source);
    if (!embed) throw new Error(originalWatchURL(activity.source) ? "watch_page_required" : "watch_source_unavailable");
    if (!canWatchInBrowser(activity.source, current)) throw new Error("watch_media_unsupported");
    return this.joinWatchMedia(id, () => embed.provider === "youtube"
      ? new YouTubeMedia(embed.id, undefined, true) : new PeerTubeMedia(embed.id, true), mode, manual, onAdmitted);
  }
  private async joinWatchMedia(id: string, createMedia: () => WatchMedia, mode: WatchMode, manual: boolean, onAdmitted?: () => void): Promise<WatchPlayer> {
    const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
    if (!activity) throw new Error("watch_unavailable");
    const media = createMedia();
    onAdmitted?.();
    const previous = this.session.stages().player(id);
    const player = this.makeWatchPlayer(id, activity.roomId, false, media, activity.source.kind, mode);
    player.inheritListening(previous);
    if (previous && (previous.presentation.kind === "external" && previous.mode === mode
      || previous.mode !== mode && !previous.error && !previous.signal.aborted)) {
      const embedded = player.presentation.kind === "embed";
      const stage = this.session.stages().stage(player.roomId);
      stage.prepareWatch(id, player);
      this.session.changed();
      try {
        // Peer bytes require a subscription. Prepare a site player before releasing the old peer route.
        if (previous.mode !== mode && mode === "peer") await this.joinWatchAndSyncClock(id, player, mode);
        await player.ready(anySignal([previous.signal, player.signal]));
        if (previous.mode !== mode && mode === "direct") await this.joinWatchAndSyncClock(id, player, mode);
        previous.signal.throwIfAborted();
        player.signal.throwIfAborted();
        const current = this.session.view().state?.watchActivities.find(value => value.id === id);
        if (!current) throw new Error("watch_unavailable");
        player.mode = mode;
        if (previous.mode === mode) player.inheritClock(previous);
        stage.useWatch(id, player);
        this.lastWatchViewing.set(player, null);
        this.reportWatchViewing(id, player);
        if (manual) this.following.preferRoute(id, mode, player.roomId);
        player.update(current.playback);
        this.session.changed();
        if (embedded) await media.waitForPresentation?.(player.signal).catch(() => {});
        if (stage.candidate(id) === player) {
          stage.finishWatchPreparation(id, player);
          this.session.changed();
        }
      } catch (error) {
        if (stage.candidate(id) === player) this.cancelWatchPage(id);
        throw error;
      }
      return player;
    }
    this.session.stages().stage(player.roomId).useWatch(id, player);
    player.update(activity.playback);
    this.session.changed();
    const ready = player.ready();
    void ready.catch(error => {
      if (!player.signal.aborted && this.session.stages().player(id) === player) {
        player.failMedia(error);
      }
    });
    try {
      await this.joinWatchAndSyncClock(id, player, mode);
      const waiting = this.following.waitingFor(id);
      if (waiting && !waiting.browser) {
        this.following.stopWaiting(id, waiting);
        this.session.changed();
      }
      this.session.browseRooms();
      if (manual) {
        const intent = this.following.current(id);
        const selected = ready.then(() => {
          if (this.following.current(id) === intent && this.session.stages().player(id) === player && !player.error) this.following.preferRoute(id, mode, player.roomId);
        });
        if (previous) await selected;
        else void selected.catch(() => {});
      }
    }
    catch (error) {
      if (!player.signal.aborted && this.session.stages().player(id) === player) this.session.retirePlayer(id);
      this.session.changed(); throw error;
    }
    return player;
  }
  leave = (id: string): Promise<void> =>
    this.session.action(`watch:${id}`, () => this.leaveWatchResource(id), false);
  private async leaveWatchResource(id: string): Promise<void> {
    const candidate = this.retirePendingWatchPlayer(id);
    const player = this.session.stages().player(id);
    const intent = this.following.current(id);
    const waiting = intent?.state === "waiting" ? intent : undefined;
    const probingActivity = this.session.pending(`watch-video:${id}`)
      ? this.session.snapshot()?.watchActivities.find(activity => activity.id === id) : undefined;
    if (player?.owner || (!waiting && !player && !candidate?.mode && !intent?.confirmed && !probingActivity)) return;
    const roomId = player?.roomId ?? waiting?.roomId ?? candidate?.roomId ?? intent?.roomId ?? probingActivity!.roomId;
    const recovering = intent?.confirmed?.recovery;
    this.following.leave(id, roomId);
    if (waiting?.predecessor) this.following.leave(waiting.predecessor.id, roomId);
    this.session.retirePlayer(id);
    this.session.refreshActivity();
    this.session.browseRooms();
    if ((recovering || probingActivity && !waiting && !player && !candidate?.mode) && !this.session.snapshot()?.watchSubscriptions.some(sub => sub.id === id)) return;
    if (this.session.view().connection === "connected") {
      const predecessor = waiting?.predecessor;
      // The room may already have moved this handoff to a later successor this page has not seen.
      if (predecessor && !this.session.snapshot()?.watchSubscriptions.some(sub => sub.id === id)) {
        if (predecessor.kind === "watch") this.session.write({ type: "join_watch", roomId, id: predecessor.id, mode: null });
        else this.session.write({ type: "subscribe", publicationId: predecessor.id, enabled: false });
      }
      await this.session.request({ type: "join_watch", roomId, id, mode: null }, roomId);
    }
  }
  /** Tells the room this page will not follow a successor it named, so the room stops naming it. */
  private declineSuccessor(roomId: string, source: { kind: "watch" | "screen"; id: string }, keepPredecessor = false): void {
    if (!this.following.decline(source.id, roomId, keepPredecessor)) return;
    void this.session.request(source.kind === "watch" ? { type: "join_watch", roomId, id: source.id, mode: null }
      : { type: "subscribe", publicationId: source.id, enabled: false }, roomId).catch(() => {});
  }
  resume = (id: string): Promise<void> =>
    this.session.action(`watch-retry:${id}`, () => this.resumeWatchPlayer(id), false);
  private async resumeWatchPlayer(id: string): Promise<void> {
    const player = this.session.stages().player(id);
    if (!player) return;
    if (player.error === "watch_update_failed") return player.publish(true);
    const media = player.media;
    if (!player.owner || !player.error || !(media instanceof PageSuppliedMedia)) return player.resume();
    await this.session.action(`watch-video:${id}`, async () => {
      let next: WatchPlayer | undefined;
      try {
        const source = this.session.view().state?.watchActivities.find(value => value.id === id);
        if (!source) throw new Error("watch_unavailable");
        next = this.makeWatchPlayer(id, player.roomId, true, new PageSuppliedMedia(media.page, media.retainedByteSource, source.playback.timeline), source.source.kind, "direct");
        await next.ready(player.signal);
        const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
        if (!activity) throw new Error("watch_unavailable");
        next.inheritClock(player);
        next.inheritListening(player);
        await next.restorePlayback(activity.playback);
        player.signal.throwIfAborted();
        if (this.session.stages().player(id) !== player) throw new DOMException("Cancelled", "AbortError");
        next.mode = player.mode;
        next.forwarding = player.forwarding;
        this.session.stages().stage(next.roomId).useWatch(id, next);
        this.session.activateOwner(id, next);
      } catch (error) {
        next?.close();
        if (this.session.stages().player(id) === player && !player.signal.aborted
          && !(error instanceof DOMException && error.name === "AbortError"))
          player.failMedia(error);
        throw error;
      }
    }, false);
  }

  projectWatches(state: ChannelSnapshot) {
    const sessionId = this.session.view().sessionId;
    const watchSubscriptions = state.watchSubscriptions.filter(value => {
      const current = this.session.stages().player(value.id);
      return current && (current.mode === value.mode || this.session.stages().pendingPlayer(value.id)?.mode === value.mode)
        || value.mode === "direct" && !!this.following.waitingFor(value.id);
    });
    return {
      watchActivities: state.watchActivities.filter(activity => activity.sessionId !== sessionId || this.session.stages().player(activity.id))
        .map(activity => ({ ...activity, viewers: activity.viewers.filter(viewer =>
          viewer.sessionId !== sessionId || watchSubscriptions.some(sub => sub.id === activity.id)) })),
      watchSubscriptions,
    };
  }

  release(): void {
    for (const id of this.watching.keys()) this.retire(id);
  }

  releaseFollowing(readmit: boolean): void {
    this.following.release(readmit);
  }
}
