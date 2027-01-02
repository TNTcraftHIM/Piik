import { directWatchFormat } from "../../shared/watch-format";
import { abortable, anySignal, BrowserUpdateRequired } from "../lib/abort-signal";
import { debugEvent } from "../lib/debug";
import { hasPeerTransport } from "../webrtc/availability";
import type { ScreenPlaybackError } from "../media/viewer-playback";
import { AppPage, type ChannelApp } from "./app-link";
import type { ByteDelivery } from "./byte-delivery";
import { canRetryRoomRequest, ChannelCommandRejected, roomRequestTimeout } from "./channel-requests";
import type { ChannelInput } from "./input";
import type { ChannelMedia } from "./media";
import { playerViewing, type ParticipantViewing } from "./presentation";
import { can, type ChannelCommand, type ChannelRequest, type ChannelSnapshot, type WatchActivity, type WatchMode, type WatchSource } from "./protocol";
import type { RoomStages } from "./room-stages";
import { canFollowInRoom, SourceFollowing, type SourceSound } from "./source-following";
import type { ChannelActions, ChannelView, OpenedPage } from "./types";
import { readWatchBytes, sameWatchByteSource } from "./watch-bytes";
import { canWatchInBrowser, originalWatchURL, sharedWatchEmbed } from "./watch-embed-source";
import { AppPageMedia, canReceivePeerWatch, createResourceWatchMedia, HTMLVideoMedia, type WatchMedia } from "./watch-media";
import { PageSuppliedMedia } from "./watch-page-media";
import { PeerTubeMedia } from "./watch-peertube-media";
import type { WatchByteReader } from "./watch-resource";
import { WatchPlayer, type WatchClockIntent } from "./watch-playback";
import { watchRoutes } from "./watch-plan";
import { YouTubeMedia } from "./watch-youtube-media";

interface ScreenWatch {
  /** Only a new attempt gets another interval in which to put negotiation first. */
  priorityUntil: number;
  moveOn?: boolean;
  playbackError?: ScreenPlaybackError;
  retry?: { controller: AbortController; available: () => boolean };
  controller: AbortController;
  operation?: Promise<void>;
}

/** Opens the address a share names in this page's own video element. A share without one has nothing to open. */
function addressedMedia({ source, playback }: WatchActivity): (() => HTMLVideoMedia) | undefined {
  const url = source.kind === "media" ? source.url : source.mediaUrl;
  if (url) return () => new HTMLVideoMedia(url, source.kind === "media" ? directWatchFormat(new URL(url)) : undefined, playback.timeline);
}

/** Whether a player that takes its picture this way can go on with what the room lists now: the same address, or the same bytes of the same sharer. */
const samePicture = (mode: WatchMode | null, before: WatchActivity, now: WatchActivity) => before.roomId === now.roomId
  && before.userId === now.userId && before.playback.timeline === now.playback.timeline
  && (mode === "peer" ? !!before.byteSource && sameWatchByteSource(before.byteSource, now.byteSource) : JSON.stringify(before.source) === JSON.stringify(now.source));

/** Whether the sharer offers other bytes of the video now than they did before. */
const offeredAnew = (before: WatchActivity | undefined, now: WatchActivity | undefined): boolean =>
  !!before && !!now?.byteSource && !sameWatchByteSource(now.byteSource, before.byteSource);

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
  subscribe(listener: () => void): () => void;
  /** Whether the room was lost, or came back, only a moment ago. */
  settling(roomId: string): boolean;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Hands the page a failure nobody waits for. The next start of the same work takes the notice away. */
  background(key: string, work: Promise<unknown>, stillWanted?: () => boolean): void;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  request: ChannelRequest;
  write(command: ChannelCommand): void;
  input(): Pick<ChannelInput, "close">;
  media(): Pick<ChannelMedia, "screenPresentation" | "receiveStage">;
  /** What a peer route reads the shared media through. */
  delivery(): Pick<ByteDelivery, "ready" | "read" | "cancel">;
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
  private readonly refreshing = new WeakMap<WatchPlayer, { foreground?: symbol; socket: WebSocket; id: string; mode: WatchMode }>();
  private readonly choosingRoute = new WeakSet<WatchPlayer>();
  private readonly lastWatchViewing = new WeakMap<WatchPlayer, ParticipantViewing | null>();
  private readonly interruptedAt = new WeakMap<WatchPlayer, number>();
  /** The videos whose bytes the sharer offered anew since this page last tried them. */
  private readonly renewed = new Set<string>();
  /** The players that play on while their activity is away with its room. Each joins it again once the room lists it. */
  private readonly away = new WeakSet<WatchPlayer>();
  private sourceWait?: { due: number; timer: ReturnType<typeof setTimeout> };

  constructor(private readonly session: SourceViewingPort) {}

  screenUnwatchPending = (id: string): boolean => this.session.pending(`watch:${id}`) && !this.watching.has(id)
    && this.following.current(id)?.state === "left";
  receiveStage = (id: string) => this.session.media().receiveStage(id, this.watching.has(id)
    || this.session.view().pending.has(`watch:${id}`) && this.following.current(id)?.state !== "left");

  isWatching(id: string): boolean { return this.watching.has(id); }
  /** Remaining priority on the channel socket for a remote screen starting here. */
  screenStartRemaining(): number {
    if (!this.watching.size) return 0;
    const { state, sessionId, localScreens, connection } = this.session.view();
    if (!state || connection !== "connected") return 0;
    const now = performance.now();
    let until = now;
    for (const [id, watch] of this.watching) {
      if (watch.priorityUntil <= until || watch.playbackError || localScreens.has(id)) continue;
      const screen = state.publications.find(p => p.id === id);
      if (screen?.kind !== "screen" || screen.paused || screen.returning || !canFollowInRoom(state, screen.roomId)) continue;
      const viewer = screen.audience.find(v => v.sessionId === sessionId);
      if (viewer?.waitingReason || viewer?.state === "failed") continue;
      const stage = this.receiveStage(id);
      if (stage && stage.step !== "ready") until = watch.priorityUntil;
    }
    return until - now;
  }
  /** Whether this page still waits for a source it watched to come back with its room. */
  awaits(id: string): boolean { return this.following.current(id)?.confirmed?.recovery === "session"; }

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

  /** Following's part of the view that shows this state: the followed sources missing from it and those this page is about to follow. */
  viewSlice(state: ChannelSnapshot | null | undefined) {
    return { missingSources: state ? this.following.missingSources(state) : [], waitingWatchPages: this.following.waitingPages() };
  }

  expireRoomRecovery(ids: ReadonlySet<string>): void {
    this.following.expireRoomRecovery(ids);
    this.endAway();
  }

  /** Whether a viewer's player outlasts the absence of its activity: while the page waits for the room, and then for a moment
      for the activity itself, with its sharer still here. */
  keeps(id: string, player: WatchPlayer, state: ChannelSnapshot): boolean {
    if (!this.away.has(player)) return false;
    const before = this.shownWatch(id);
    if (canFollowInRoom(state, player.roomId)) {
      const back = state.watchActivities.find(activity => activity.id === id);
      if (back) return !before || samePicture(player.mode, before, back);
      if (!this.session.settling(player.roomId)
        || [...state.watchActivities, ...state.publications].some(next => "predecessor" in next && next.predecessor?.id === id)) return false;
    }
    return this.awaits(id) && state.sessions.some(session => session.id === before?.sessionId);
  }
  private shownWatch(id: string): WatchActivity | undefined {
    return this.session.view().state?.watchActivities.find(activity => activity.id === id);
  }
  /** Ends the players whose wait has run out. */
  private endAway(): void {
    const state = this.session.snapshot();
    if (state) for (const [id, player] of [...this.session.stages().players()])
      if (this.away.has(player) && !this.keeps(id, player, state)) this.session.retirePlayer(id);
  }

  sound = (id: string): SourceSound | undefined => this.following.sound(id);
  setSound = (id: string, sound: SourceSound): void => this.following.setSound(id, sound);
  /** A new player starts at the sound the person set for its source. */
  private async restoreSound(id: string, player: WatchPlayer): Promise<void> {
    const sound = this.sound(id);
    if (sound) await player.startListening({ volume: Math.min(sound.level, 1), muted: sound.muted });
  }

  playbackError = (id: string): ScreenPlaybackError | undefined => this.watching.get(id)?.playbackError;

  presentation: ChannelActions["screenPresentation"] = (flowId, stream, state, playbackError) => {
    this.session.media().screenPresentation(flowId, stream, state, playbackError === undefined ? undefined : id => {
      const watch = this.watching.get(id);
      if (watch && !watch.retry && !this.session.view().localScreens.has(id)) watch.playbackError = playbackError;
    }, playbackError);
  };

  /** A stream clears playback failure. Only a ready input finishes startup, even if the route later changes. */
  updateScreenInputs(ids: Iterable<string>): void {
    for (const id of ids) {
      const watch = this.watching.get(id);
      if (!watch) continue;
      delete watch.playbackError;
      if (watch.priorityUntil && this.receiveStage(id)?.step === "ready") watch.priorityUntil = 0;
    }
  }

  watch(publicationId: string, roomId?: string, signal?: AbortSignal): Promise<void> {
    return this.open(publicationId, roomId, signal, !this.following.follows(publicationId));
  }
  /** Opens a source the person asked for. One that continues what they watch says nothing about the sharer's other shares,
      and the room's answer clears what it continues, so that is read first. */
  private async choose(id: string, open: () => Promise<void>): Promise<void> {
    const another = !this.following.follows(id);
    await open();
    if (another) this.moveOn(id);
  }
  private moveOn(id: string): void {
    const state = this.session.view().state;
    if (!state) return;
    this.following.moveOn(id, state);
    this.session.changed();
  }
  /** Watches again without being asked: a lost subscription, or the share that follows the one being watched. */
  private reopen(publicationId: string, roomId?: string): Promise<void> {
    const opening = this.open(publicationId, roomId);
    this.session.background(`watch:${publicationId}`, opening);
    return opening;
  }
  private open(publicationId: string, roomId?: string, signal?: AbortSignal, moveOn = this.watching.get(publicationId)?.moveOn): Promise<void> {
    const watch: ScreenWatch = { controller: new AbortController(), moveOn, priorityUntil: performance.now() + roomRequestTimeout };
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
        await this.session.request({ type: "subscribe", publicationId, enabled: true }, { roomId, signal: lifetime });
        if (signal?.aborted || this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
      } catch (error) {
        if (this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
        if (!signal?.aborted && error instanceof Error && error.message === "disconnected") return;
        this.retire(publicationId);
        this.session.refreshActivity();
        if (signal?.aborted) throw new DOMException("Capture cancelled", "AbortError");
        throw error;
      }
      // A disconnected attempt stays pending until the resumed subscription succeeds.
      if (watch.moveOn) {
        watch.moveOn = false;
        this.moveOn(publicationId);
      }
    });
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
    });
  };
  retryPicture = (publicationId: string): Promise<void> => this.session.action(`retry-picture:${publicationId}`, async () => {
    const current = this.session.context();
    const publication = this.session.view().state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    const watch = this.watching.get(publicationId);
    if (!publication || !watch || this.session.view().localScreens.has(publicationId)) throw new Error("publication_unavailable");
    if (watch.operation) throw new Error("operation_pending");
    const context = this.session.connectionContext(publication.roomId, publicationId);
    const controller = new AbortController();
    watch.priorityUntil = performance.now() + roomRequestTimeout;
    watch.retry = { controller, available: context.available };
    if (watch.playbackError !== undefined) {
      delete watch.playbackError;
      this.session.changed();
    }
    const check = () => { controller.signal.throwIfAborted(); current(); context.current("publication"); };
    this.session.input().close(publicationId);
    let withdrawn = false;
    try {
      await this.session.request({ type: "subscribe", publicationId, enabled: false }, { roomId: publication.roomId, signal: controller.signal });
      withdrawn = true;
      check();
      await this.session.request({ type: "subscribe", publicationId, enabled: true }, { roomId: publication.roomId, signal: controller.signal });
      check();
    } catch (error) {
      controller.signal.throwIfAborted();
      // A lost connection keeps the watch, which the resumed one subscribes again.
      if (withdrawn && this.watching.get(publicationId) === watch && !(error instanceof Error && error.message === "disconnected")) {
        this.retire(publicationId);
        this.session.refreshActivity();
      }
      throw error;
    } finally {
      delete watch.retry;
      this.session.browseRooms();
    }
  });

  /** A resumed connection, or one room whose writer is back, drops the screen subscriptions this page no longer watches
      and renews the watches it lost. */
  resumed(state: ChannelSnapshot, roomId?: string): void {
    const screens = new Set(state.publications.flatMap(({ kind, id, roomId: room }) => kind === "screen" && (roomId === undefined || room === roomId) ? id : []));
    for (const id of state.subscriptions) {
      if (screens.has(id) && !this.watching.has(id)) this.session.write({ type: "subscribe", publicationId: id, enabled: false });
    }
    for (const id of this.watching.keys()) {
      if ((roomId === undefined || screens.has(id)) && !state.subscriptions.includes(id) && !this.session.pending(`watch:${id}`))
        void this.reopen(id).catch(() => {});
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
    // A reused activity id alone cannot bind a retained player to a different resource.
    for (const next of state.watchActivities) {
      const player = this.session.stages().player(next.id);
      if (!player || !this.away.has(player)) continue;
      const before = this.shownWatch(next.id);
      if (before && !samePicture(player.mode, before, next)) this.session.retirePlayer(next.id);
    }
    const { nextScreens, nextWatches, declined } = this.following.observeSnapshot(state, previous);
    if (restoring) {
      // Welcome can retain a stalled player without its subscription. Only a fresh join can report for it.
      for (const [id, player] of this.session.stages().players()) {
        if (!state.watchSubscriptions.some(sub => sub.id === id && sub.mode === player.mode)) this.lastWatchViewing.delete(player);
      }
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
    for (const next of nextWatches) this.playOn(next);
    this.waitForSources(state);
    return { nextScreens, nextWatches };
  }

  /** A player whose activity returned under a new ID goes on with it. */
  private playOn(next: WatchActivity): void {
    const from = next.predecessor?.id, player = from && this.session.stages().player(from), before = from && this.shownWatch(from);
    if (!player || !before || !player.mode || !this.away.has(player) || player.error || !samePicture(player.mode, before, next)) return;
    this.session.stages().get(player.roomId)!.moveWatch(from, next.id);
    if (!this.following.waitingFor(next.id)?.preference) this.following.takeRoute(next.id, next.roomId, player.mode);
  }

  /** Joins an activity again for the player that played on through its absence. */
  private async rejoin(id: string, player: WatchPlayer): Promise<void> {
    const socket = this.session.socket(), follow = this.following.current(id);
    try { await this.renewWatch(id, player, player.mode!, "refresh"); }
    catch (error) {
      if (this.session.socket() !== socket || error instanceof DOMException && error.name === "AbortError") return;
      this.session.retirePlayer(id);
      this.session.refreshActivity();
      this.joinRefused(id, follow, socket, error);
    }
  }
  /** The room did not take this page into an activity it follows, so the page lets that go. */
  private joinRefused(id: string, follow: ReturnType<SourceFollowing["current"]>, socket: WebSocket | null, error: unknown): void {
    const code = error instanceof Error ? error.message : undefined;
    // The activity is gone: nothing to decline, and this record keeps the receiving method for the successor the room names next.
    if (!follow || code === "watch_unavailable" || this.session.socket() !== socket || this.following.current(id) !== follow) return;
    this.declineSuccessor(follow.roomId, { kind: "watch", id }, code === "room_busy");
  }

  /** Once a room is back, the shares this page followed there have as long to return as the room itself had. */
  private waitForSources(state: ChannelSnapshot): boolean {
    const now = performance.now();
    const { due, ended } = this.following.sourceWait(state, now);
    if (this.sourceWait?.due === due) return ended;
    this.stopSourceWait();
    if (due !== Infinity) this.sourceWait = { due, timer: setTimeout(() => {
      this.sourceWait = undefined;
      const current = this.session.snapshot();
      if (current && this.waitForSources(current)) this.session.changed();
    }, due - now) };
    return ended;
  }
  private stopSourceWait(): void {
    clearTimeout(this.sourceWait?.timer);
    this.sourceWait = undefined;
  }

  /** Follows what the snapshot named and moves a player whose route failed to its next one, once the view shows the snapshot. */
  follow(state: ChannelSnapshot, previous: ChannelSnapshot | undefined, restoring: boolean, { nextScreens, nextWatches }: Successors): void {
    for (const id of this.renewed) if (!state.watchActivities.some(activity => activity.id === id)) this.renewed.delete(id);
    // Noted before anything here joins, since a join from here on tries what this snapshot offers.
    for (const now of state.watchActivities) if (offeredAnew(previous?.watchActivities.find(before => before.id === now.id), now)) this.renewed.add(now.id);
    for (const [id, player] of this.session.stages().players()) {
      if (!this.away.has(player) || !canFollowInRoom(state, player.roomId) || !state.watchActivities.some(activity => activity.id === id)) continue;
      this.away.delete(player);
      void this.rejoin(id, player);
    }
    for (const [id, waiting] of this.following.waitingSources()) {
      const next = state.watchActivities.find(activity => activity.id === id);
      const subscription = state.watchSubscriptions.find(sub => sub.id === id), joined = !!subscription;
      const player = this.session.stages().player(id);
      if (this.following.settleWait(id, waiting, { present: !!next, joined, playing: !!player && player.mode === subscription?.mode }, state, previous) || !next) {
        this.session.changed();
        continue;
      }
      // A supplied file has no page to open. Use the same capability test when the grant arrives late.
      const file = next.byteSource?.format === "file" && !originalWatchURL(next.source);
      const playableFile = file && hasPeerTransport() && this.watchRoutesOf(next)[0] === "peer";
      if (!player && (nextWatches.includes(next) || restoring && (waiting.browser || !joined))) {
        const socket = this.session.socket();
        const supplied = playableFile && !joined && !this.session.stages().pendingPlayer(id) && waiting.preference !== "direct";
        const opening: Promise<unknown> = waiting.browser || supplied
          ? this.followWatchVideo(id, () => this.openWatchVideo(id, waiting.preference))
          : this.session.request({ type: "join_watch", roomId: waiting.roomId, id, mode: "direct" });
        void opening.catch(error => this.joinRefused(id, waiting, socket, error));
      }
      if (waiting.browser || !joined || !next.byteSource || player || this.session.stages().pendingPlayer(id) || (file && !playableFile)) continue;
      const before = previous?.watchActivities.find(activity => activity.id === id);
      if (before?.byteSource && previous?.watchSubscriptions.some(sub => sub.id === id)) continue;
      if (waiting.priorMode === "peer" || !(this.session.view().pagePlayer && originalWatchURL(next.source)) || next.playback.timeline === "program") {
        void this.followWatchVideo<unknown>(id, () => waiting.preference === "peer" ? this.openWatchVideo(id, "peer")
          : this.session.action(`watch-video:${id}`,
            () => this.joinWatchRoute(id, "peer", false, () => this.following.takeRoute(id, waiting.roomId, "peer")))).catch(() => {});
      }
    }
    for (const [id] of this.following.entries()) {
      const player = this.session.stages().player(id);
      if (player) {
        if (player.error) void this.followWatchFailure(id, player);
      }
      else this.following.retireIfGone(id, state);
    }
    for (const next of nextScreens) {
      const socket = this.session.socket();
      void this.reopen(next.id, next.roomId).catch(() => {
        // The share is gone: nothing to decline, and the follow stays for the successor the room names next.
        if (!this.session.snapshot()?.publications.some(publication => publication.id === next.id)) return;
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
    const start = performance.now(), socket = this.session.socket();
    const refresh = this.refreshing.get(player);
    const { serverTime } = await this.session.request({ type: "join_watch", roomId: player.roomId, id, mode }, { signal: player.signal });
    player.signal.throwIfAborted();
    if (socket !== this.session.socket() || player.mode !== mode || refresh && this.refreshing.get(player) !== refresh)
      throw new DOMException("Watch replaced", "AbortError");
    player.calibrate(serverTime, start, performance.now(), clockIntent);
    this.lastWatchViewing.set(player, null);
    this.reportWatchViewing(id, player);
  }
  // A refused admission can retire its retained viewer. A fresh subscription or
  // a handoff still preparing its first picture has already taken responsibility.
  private async renewWatch(id: string, player: WatchPlayer, mode: WatchMode, intent: WatchClockIntent, foreground?: symbol): Promise<void> {
    const socket = this.session.socket();
    if (!socket) throw new Error("disconnected");
    const refresh = { foreground, socket, id, mode };
    this.refreshing.set(player, refresh);
    try {
      await this.joinWatchAndSyncClock(id, player, mode, intent);
    } catch (error) {
      if (this.refreshing.get(player) !== refresh || player.signal.aborted) throw new DOMException("Watch replaced", "AbortError");
      if (error instanceof ChannelCommandRejected && !canRetryRoomRequest(error) && !player.owner && !this.lastWatchViewing.has(player)) {
        if (this.pendingRefresh(id, player, mode) !== refresh || this.session.stages().player(id) !== player ||
            this.session.stages().get(player.roomId)?.hasJoiningCandidate(id) ||
            this.session.snapshot()?.watchSubscriptions.some(sub => sub.id === id && sub.mode === mode))
          throw new DOMException("Watch replaced", "AbortError");
        this.session.retirePlayer(id);
        this.session.refreshActivity();
        this.session.browseRooms();
      }
      throw error;
    } finally {
      if (this.refreshing.get(player) === refresh) this.refreshing.delete(player);
    }
  }
  private pendingRefresh(id: string, player: WatchPlayer, mode: WatchMode) {
    const request = this.refreshing.get(player);
    return request?.id === id && request.mode === mode && request.socket === this.session.socket() ? request : undefined;
  }
  resumeWatches = async (clockIntent: WatchClockIntent = "join", foreground?: symbol): Promise<void> => {
    if (this.session.view().connection !== "connected") return;
    await Promise.all([...this.session.stages().players()].map(async ([id, player]) => {
      // Once the candidate requests its mode, it owns the subscription until commit or cancellation.
      if (player.mode === null || player.signal.aborted || this.away.has(player) || this.session.stages().get(player.roomId)?.watchReadmission(player)
        || this.session.stages().get(player.roomId)?.hasJoiningCandidate(id)
        || this.following.waitingFor(id)?.browser && this.session.pending(`watch-video:${id}`)) return;
      const pending = this.pendingRefresh(id, player, player.mode);
      if (foreground && pending && (!pending.foreground || pending.foreground === foreground)) return;
      try {
        await this.renewWatch(id, player, player.mode, clockIntent, foreground);
        if (player.owner && this.session.stages().player(id) === player) await this.session.reconcileBytes(id, player);
        if (player.owner && this.session.stages().player(id) === player) await player.publish();
      } catch { /* Session recovery owns disconnection and authority retirement. */ }
    }));
  };
  makeWatchPlayer(id: string, roomId: string, owner: boolean, media: WatchMedia,
    sourceKind: WatchSource["kind"], mode: WatchMode): WatchPlayer {
    const player = new WatchPlayer(roomId, owner, media, () => {
      const current = this.session.stages().get(roomId)?.watchId(player) ?? id;
      this.session.changed(); this.reportWatchViewing(current, player); void this.followWatchFailure(current, player);
    }, () => {
      const current = this.session.stages().get(roomId)?.watchId(player);
      if (current)
        void (owner ? this.session.stopOwned(current, "media-closed") : this.leaveWatchResource(current)).catch(() => {});
      else if (this.session.stages().pendingPlayer(id) === player) this.cancelWatchPage(id);
    }, { activityId: id, sourceKind, route: media instanceof AppPageMedia ? "original-page"
      : media instanceof PageSuppliedMedia ? "app-resource" : mode });
    player.onListening = ({ volume, muted }) => {
      const current = this.session.stages().get(roomId)?.watchId(player);
      if (current) this.setSound(current, { level: volume, muted });
    };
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
    // Supersede an earlier rejoin before its answer can retire the retained player.
    if (current?.mode) void this.renewWatch(id, current, current.mode, "refresh").catch(() => {});
    else void this.session.request({ type: "join_watch", roomId: candidate.roomId, id, mode: null }).catch(() => {});
  };
  /** Whether another way of receiving this video is still being prepared beside the one that plays. */
  watchSwitching = (id: string): boolean => {
    const player = this.session.stages().player(id), candidate = this.session.stages().pendingPlayer(id);
    return !!player && !!candidate && candidate !== player;
  };
  watchEmbedPreparation = (id: string): WatchMedia | undefined => {
    const candidate = this.session.stages().pendingPlayer(id);
    return candidate?.presentation.kind === "embed" ? candidate.media : undefined;
  };
  openOriginalPage = (id: string): Promise<void> => {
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
    });
  };
  chooseOriginalPageVideo = (id: string, candidateId: string): Promise<void> => {
    return this.choose(id, () => this.session.action(`watch-video:${id}`, async () => {
      const player = this.session.stages().pendingPlayer(id), media = player?.media;
      const page = media?.page;
      if (!player || !(media instanceof AppPageMedia) || !(page instanceof AppPage) || !page.candidates.some(value => value.id === candidateId)) throw new Error("watch_page_unavailable");
      try {
        await page.select(candidateId, true);
        player.signal.throwIfAborted();
        media.bindCandidate(candidateId);
        await player.ready();
        await this.joinWatchAndSyncClock(id, player, "direct");
        await this.restoreSound(id, player);
        const activity = this.session.view().state?.watchActivities.find(activity => activity.id === id);
        if (!activity || this.session.stages().pendingPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
        this.following.preferRoute(id, "direct", player.roomId);
        const waiting = this.following.waitingFor(id);
        if (waiting) this.following.stopWaiting(id, waiting);
        this.session.stages().stage(player.roomId).confirmWatch(id, player);
        this.reportWatchViewing(id, player);
        player.update(activity.playback);
        this.session.refreshActivity();
        this.session.browseRooms();
      } catch (error) {
        if (this.session.stages().pendingPlayer(id) === player) this.cancelWatchPage(id);
        throw error;
      }
    }));
  };
  originalPage = (id: string): OpenedPage | undefined => {
    const page = this.session.stages().pendingPlayer(id)?.media.page;
    return page instanceof AppPage ? { pageId: page.id, url: page.url, candidates: page.candidates } : undefined;
  };
  focusOriginalPage = async (id: string): Promise<void> => {
    await (this.session.stages().pendingPlayer(id)?.media.page ?? this.session.stages().player(id)?.media.page)?.focus();
  };
  private watchRoutesOf(activity: WatchActivity): WatchMode[] {
    return watchRoutes(activity, canReceivePeerWatch, this.session.stages().player(activity.id));
  }
  /** A route that failed gives its place to the next one this endpoint has not taken for the activity. When the sharer offers
   *  the video's bytes anew, their route counts as not taken, and one the person chose is joined again. */
  private async followWatchFailure(id: string, player: WatchPlayer): Promise<void> {
    const taken = this.following.current(id)?.routes, key = `watch-video:${id}`;
    if (player.owner || this.away.has(player) || !player.error || player.error === "watch_update_failed" || player.error === "watch_live_position_unavailable"
      || this.session.stages().player(id) !== player || this.session.pending(key)) return;
    const { state, connection } = this.session.view();
    if (!state) return;
    const activity = state.watchActivities.find(value => value.id === id);
    if (!activity) return;
    const next = this.watchRoutesOf(activity).find(route => taken && !taken.has(route)
      || route === "peer" && this.renewed.has(id) && (taken || player.mode === "peer"));
    if (!next) {
      // A failed range response cannot resume even when the same route comes back.
      const video = player.video;
      if (connection !== "connected" || !video || !this.canResumeFile(state, activity, player)) return;
      const position = video.currentTime;
      // A reload or a seek alone can paint the same frame again. Require actual
      // playback away from the interruption before repeating an automatic retry.
      const last = this.interruptedAt.get(player);
      if (last !== undefined && (last === position || !video.played.length)) return;
      this.interruptedAt.set(player, position);
      const resumed = await this.followWatchVideo(id, () => this.session.action(key, () =>
        this.joinPeerMedia(activity, false, undefined, true))).catch(() => {});
      if (resumed) this.interruptedAt.set(resumed, position);
      this.followNewerOffer(id);
      return;
    }
    const from = player.mode;
    const successor = await this.followWatchVideo(id, () => this.session.action(key, () => {
      this.following.triedFallback(id, next);
      return this.joinWatchRoute(id, next, false);
    })).catch(() => {});
    if (successor && this.session.stages().player(id) === successor && successor !== player && next !== from) { successor.fallbackFrom = from; this.session.changed(); }
    this.followNewerOffer(id);
  }
  /** A join holds off what the snapshots bring while it runs, so an offer newer than the one it tried is followed once it is over. */
  private followNewerOffer(id: string): void {
    const player = this.session.stages().player(id);
    if (player && this.renewed.has(id)) void this.followWatchFailure(id, player);
  }
  private canResumeFile(state: ChannelSnapshot, { id, roomId, byteSource }: WatchActivity, player: WatchPlayer): boolean {
    if (player.mode !== "peer" || byteSource?.format !== "file" || player.roomId !== roomId
      || player.error !== "watch_media_unavailable" || player.video?.error?.code !== 2 || !player.hasPresentedFrame
      || player.signal.aborted || player.blocked || this.session.stages().pendingPlayer(id)
      || !this.lastWatchViewing.has(player) || !canFollowInRoom(state, roomId)) return false;
    return state.watchSubscriptions.some(sub => sub.id === id && sub.mode === "peer")
      && state.watchBytes.some(plan => plan.roomId === roomId && plan.activityId === id
        && plan.receiving && plan.upstream !== null && sameWatchByteSource(byteSource, plan.source));
  }
  /** Joins a watched activity without being asked: its successor, or the next route after one that failed. */
  private followWatchVideo<T>(id: string, join: () => Promise<T>): Promise<T> {
    const joining = join();
    this.session.background(`watch-video:${id}`, joining);
    return joining;
  }
  join = (id: string, mode?: WatchMode): Promise<void> => this.choose(id, () => this.openWatchVideo(id, mode));
  private openWatchVideo(id: string, mode: WatchMode | undefined): Promise<void> {
    const followFailure = () => {
      const player = this.session.stages().player(id);
      if (player) void this.followWatchFailure(id, player);
    };
    return this.session.action(`watch-video:${id}`, async () => {
      debugEvent("watch", "join-requested", { activityId: id, requestedRoute: mode ?? "auto", manual: mode !== undefined });
      const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
      if (mode) {
        if (mode === "peer" && this.following.waitingFor(id)?.browser && !(activity && this.watchRoutesOf(activity).includes(mode)))
          throw new Error("watch_source_unavailable");
        await this.joinWatchRoute(id, mode, true);
        return;
      }
      if (!activity) throw new Error("watch_unavailable");
      // With no route at all, the direct one names what is missing.
      const route = this.watchRoutesOf(activity)[0] ?? "direct";
      await this.joinWatchRoute(id, route, false, () => this.following.takeRoute(id, activity.roomId, route));
    }).then(followFailure, error => {
      if (!(error instanceof BrowserUpdateRequired)) followFailure();
      throw error;
    });
  }
  private async joinWatchRoute(id: string, mode: WatchMode, manual: boolean, onAdmitted?: () => void): Promise<WatchPlayer> {
    const current = this.session.stages().player(id);
    const sameViewer = manual && current?.mode === mode && !current.owner && !current.error;
    if (sameViewer && !this.lastWatchViewing.has(current)) {
      // An unfinished download cannot tell us whether the room admitted this viewer.
      if (this.pendingRefresh(id, current, mode)) return current;
      await this.renewWatch(id, current, mode, "join");
    }
    const retry = sameViewer && !current.blocked && current.waitingForPicture && current.media instanceof HTMLVideoMedia;
    if (current?.mode === mode && !current.error && !retry && current.presentation.kind !== "external") {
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
    if (mode === "peer") return this.joinPeerMedia(activity, manual, onAdmitted, retry);
    const address = addressedMedia(activity);
    if (address) return this.joinWatchMedia(activity, address, mode, manual, onAdmitted, retry);
    const embed = sharedWatchEmbed(activity.source);
    if (!embed) throw new Error(originalWatchURL(activity.source) ? "watch_page_required" : "watch_source_unavailable");
    if (!canWatchInBrowser(activity.source, current)) throw new Error("watch_media_unsupported");
    return this.joinWatchMedia(activity, () => embed.provider === "youtube"
      ? new YouTubeMedia(embed.id, undefined, true) : new PeerTubeMedia(embed.id, true), mode, manual, onAdmitted);
  }
  private joinPeerMedia(activity: WatchActivity, manual: boolean, onAdmitted?: () => void, retry = false) {
    const { id, byteSource } = activity;
    if (!byteSource) throw new Error("watch_source_unavailable");
    this.renewed.delete(id);
    let receivedBytes = false;
    return this.joinWatchMedia(activity, player => createResourceWatchMedia(byteSource, async (...range) => {
      const result = await this.readPeer(player(), id, ...range);
      if (!receivedBytes && result.bytes.length) {
        receivedBytes = true;
        debugEvent("watch", "first-peer-bytes", { activityId: id });
      }
      return result;
    }, activity.playback.timeline, () => this.session.delivery().ready()), "peer", manual, onAdmitted, retry);
  }
  /** A retained player may get a new activity ID. Discard late answers and
      repeat the read only under the activity that now owns the player. */
  private async readPeer(player: WatchPlayer, joined: string, ...[resourceId, offset, length, signal]: Parameters<WatchByteReader>): ReturnType<WatchByteReader> {
    const { roomId } = player;
    const listed = () => {
      const activity = this.shownWatch(this.session.stages().get(roomId)?.watchId(player) ?? joined);
      return activity?.returning ? undefined : activity?.id;
    };
    for (;;) {
      signal.throwIfAborted();
      player.signal.throwIfAborted();
      const activityId = listed();
      if (activityId === undefined) {
        let unsubscribe: () => void;
        const available = new Promise<void>(resolve => {
          unsubscribe = this.session.subscribe(() => { if (listed()) resolve(); });
        });
        try { await abortable(available, anySignal([signal, player.signal])); }
        finally { unsubscribe!(); }
        continue;
      }
      try {
        const result = await readWatchBytes(this.session.delivery(), { roomId, activityId, resourceId }, offset, length, signal);
        signal.throwIfAborted();
        player.signal.throwIfAborted();
        if (listed() === activityId) return result;
      } catch (error) { if (signal.aborted || player.signal.aborted || listed() === activityId) throw error; }
    }
  }
  private async joinWatchMedia(activity: WatchActivity, createMedia: (player: () => WatchPlayer) => WatchMedia, mode: WatchMode, manual: boolean,
    onAdmitted?: () => void, retrying = false): Promise<WatchPlayer> {
    const { id } = activity;
    const previous = this.session.stages().player(id);
    const retry = retrying && previous?.media instanceof HTMLVideoMedia;
    // Release the stalled download before a new element can join the same request.
    if (retry && !previous.error) previous.media.giveUp();
    const media = createMedia(() => player);
    onAdmitted?.();
    const player: WatchPlayer = this.makeWatchPlayer(id, activity.roomId, false, media, activity.source.kind, mode);
    void this.restoreSound(id, player);
    // The viewer's track choices stay with the same byte source. A changed one has already closed the old player.
    const chosen = previous && !previous.signal.aborted && previous.media instanceof HTMLVideoMedia
      && !(previous.media instanceof PageSuppliedMedia) && media instanceof HTMLVideoMedia ? media : undefined;
    chosen?.inheritTrackChoices(previous!.media as HTMLVideoMedia);
    if (previous && (previous.presentation.kind === "external" && previous.mode === mode
      || previous.mode !== mode && !previous.error && !previous.signal.aborted)) {
      previous.hintStartPosition(media, activity.playback);
      const embedded = player.presentation.kind === "embed";
      const stage = this.session.stages().stage(player.roomId);
      stage.prepareWatch(id, player);
      this.session.changed();
      try {
        // Peer bytes require a subscription. Prepare a site player before releasing the old peer route.
        if (previous.mode !== mode && mode === "peer") await this.joinWatchAndSyncClock(id, player, mode);
        await player.ready(anySignal([previous.signal, player.signal]));
        // The old player kept playing meanwhile, and its choices are the latest.
        chosen?.inheritTrackChoices(previous.media as HTMLVideoMedia);
        chosen?.restoreTracks();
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
    // The room has already admitted this viewer. A retry only replaces its local download.
    if (retry) {
      player.mode = mode;
      player.inheritClock(previous);
      player.fallbackFrom = previous.fallbackFrom;
      this.lastWatchViewing.set(player, this.lastWatchViewing.get(previous) ?? null);
    }
    this.session.stages().stage(player.roomId).useWatch(id, player);
    player.update(activity.playback);
    this.session.changed();
    const ready = chosen ? player.ready().then(() => chosen.restoreTracks()) : player.ready();
    void ready.catch(error => {
      if (!player.signal.aborted && this.session.stages().player(id) === player) {
        player.failMedia(error);
      }
    });
    if (retry) this.reportWatchViewing(id, player);
    else try {
      await this.joinWatchAndSyncClock(id, player, mode);
      const waiting = this.following.waitingFor(id);
      if (waiting && !waiting.browser) {
        this.following.stopWaiting(id, waiting);
        this.session.changed();
      }
      this.session.browseRooms();
    }
    catch (error) {
      if (!player.signal.aborted && this.session.stages().player(id) === player) this.session.retirePlayer(id);
      this.session.changed(); throw error;
    }
    // A stalled download can be replaced before it confirms the viewer's choice.
    // Retrying an automatic route must leave it automatic.
    if (manual && (!retry || this.choosingRoute.has(previous))) {
      this.choosingRoute.add(player);
      void ready.then(() => {
        this.choosingRoute.delete(player);
        if (this.session.stages().player(id) === player && !player.error) this.following.preferRoute(id, mode, player.roomId);
      }, () => this.choosingRoute.delete(player));
    }
    return player;
  }
  leave = (id: string): Promise<void> =>
    this.session.action(`watch:${id}`, () => this.leaveWatchResource(id));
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
      await this.session.request({ type: "join_watch", roomId, id, mode: null });
    }
  }
  /** Tells the room this page will not follow a successor it named, so the room stops naming it. */
  private declineSuccessor(roomId: string, source: { kind: "watch" | "screen"; id: string }, keepPredecessor = false): void {
    if (!this.following.decline(source.id, roomId, keepPredecessor)) return;
    void this.session.request(source.kind === "watch" ? { type: "join_watch", roomId, id: source.id, mode: null }
      : { type: "subscribe", publicationId: source.id, enabled: false }, { roomId }).catch(() => {});
    this.session.changed();
  }
  /** The owner's failed videos now opening again. */
  private readonly reopening = new Map<string, AbortController>();
  /** Asked again while a failed video still opens, this gives that attempt up and opens the video anew. */
  resume = async (id: string): Promise<void> => {
    const attempt = this.reopening.get(id);
    if (attempt) attempt.abort();
    else await this.session.action(`watch-retry:${id}`, () => this.resumeWatchPlayer(id));
  };
  private async resumeWatchPlayer(id: string): Promise<void> {
    const player = this.session.stages().player(id);
    if (!player) return;
    if (player.error === "watch_update_failed") return player.publish();
    const { video } = player;
    if (!player.owner || !video || player.blocked && !player.error) return player.resume();
    if (!player.error && player.media instanceof HTMLVideoMedia) player.media.giveUp();
    await this.session.action(`watch-video:${id}`, async () => {
      try {
        for (let opened = false; !opened;) {
          const attempt = new AbortController();
          this.reopening.set(id, attempt);
          opened = await this.reopenWatchVideo(id, player, video, anySignal([player.signal, attempt.signal])).then(() => true, error => {
            if (!attempt.signal.aborted || player.signal.aborted) throw error;
            return false;
          });
        }
      } finally { this.reopening.delete(id); }
    });
  }
  private async reopenWatchVideo(id: string, player: WatchPlayer, video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
    const { media } = player;
    let next: WatchPlayer | undefined;
    try {
      const source = this.session.view().state?.watchActivities.find(value => value.id === id);
      if (!source) throw new Error("watch_unavailable");
      const create = media instanceof PageSuppliedMedia
        ? () => new PageSuppliedMedia(media.page, media.retainedByteSource, source.playback.timeline) : addressedMedia(source);
      if (!create) throw new Error("watch_source_unavailable");
      next = this.makeWatchPlayer(id, player.roomId, true, create(), source.source.kind, "direct");
      player.hintStartPosition(next.media, source.playback);
      await next.ready(signal);
      const activity = this.session.view().state?.watchActivities.find(value => value.id === id);
      if (!activity) throw new Error("watch_unavailable");
      next.inheritClock(player);
      if (media instanceof HTMLVideoMedia && next.media instanceof HTMLVideoMedia) next.media.restoreTracks(media);
      await this.restoreSound(id, next);
      // The room stands still while the sharer waits for data. Whether the video plays on is the failed player's to say:
      // a browser pauses a file that failed, so what was last read before counts too.
      await next.restorePlayback(activity.playback, video.paused && player.mediaState?.paused !== false);
      signal.throwIfAborted();
      if (this.session.stages().player(id) !== player) throw new DOMException("Cancelled", "AbortError");
      next.mode = player.mode;
      next.forwarding = player.forwarding;
      this.session.stages().stage(next.roomId).useWatch(id, next);
      this.session.activateOwner(id, next);
    } catch (error) {
      next?.close();
      if (this.session.stages().player(id) === player && !signal.aborted
        && !(error instanceof DOMException && error.name === "AbortError"))
        player.failMedia(error);
      throw error;
    }
  }

  projectWatches(state: ChannelSnapshot, activities: readonly WatchActivity[], shown: ChannelSnapshot | null) {
    const sessionId = this.session.view().sessionId;
    const watchSubscriptions = state.watchSubscriptions.filter(value => {
      const current = this.session.stages().player(value.id);
      return current && (current.mode === value.mode || this.session.stages().pendingPlayer(value.id)?.mode === value.mode)
        || value.mode === "direct" && !!this.following.waitingFor(value.id);
    });
    watchSubscriptions.push(...shown?.watchSubscriptions.filter(({ id }) => this.awaits(id)
      && activities.some(activity => activity.id === id && activity.returning)) ?? []);
    return {
      watchActivities: activities.filter(activity => activity.sessionId !== sessionId || this.session.stages().player(activity.id))
        .map(activity => ({ ...activity, viewers: activity.viewers.filter(viewer =>
          viewer.sessionId !== sessionId || watchSubscriptions.some(sub => sub.id === activity.id)) })),
      watchSubscriptions,
    };
  }

  release(): void {
    for (const id of this.watching.keys()) this.retire(id);
  }

  releaseFollowing(readmit: boolean): void {
    this.stopSourceWait();
    this.following.release(readmit);
  }

  /** These rooms lost their writer: this page follows what it watched there again under the next one. */
  awaitRooms(rooms: ReadonlySet<string>): void {
    this.following.awaitRooms(rooms);
    for (const [, player] of this.session.stages().players()) if (rooms.has(player.roomId) && !player.owner && player.mode) {
      this.away.add(player);
      this.refreshing.delete(player);
      this.lastWatchViewing.delete(player);
    }
  }
}
