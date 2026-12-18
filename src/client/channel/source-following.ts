import { canWatchInBrowser } from "./watch-embed-source";
import { can, type ChannelPublication, type ChannelSnapshot, type WatchActivity, type WatchMode } from "./protocol";

/**
 * What this page intends toward one watch source or screen publication: to follow it once it can, to follow it, or
 * to stay away. The confirmed subscription stays the room's, read from its snapshot, and player readiness stays Stage's.
 *
 * A change of state replaces the record's object and a change of a field writes in place. Code that awaits and then
 * asks whether the record it started from is still the current one compares objects, and relies on this.
 */
interface SourceIntent {
  roomId: string;
  confirmed?: { kind: "screen" | "watch"; userId: string; mode?: WatchMode; successor?: string; recovery?: "session" | "screen" };
  /** The route this page's person chose by a switch that succeeded. A named successor starts with its predecessor's. */
  preference?: WatchMode;
  /** The routes this page took by itself for the source. While it has any, the page chooses, not the person. */
  routes?: ReadonlySet<WatchMode>;
}
/**
 * A successor the room named waits until this page follows it, carrying the source it replaces and the mode this page
 * received that one by. A source this page left stays left until the room no longer names it or a successor of it.
 */
type FollowingState =
  | { state: "waiting"; predecessor?: { readonly kind: "watch" | "screen"; readonly id: string }; priorMode: WatchMode; browser: boolean }
  | { state: "followed" | "left" };
type Intent = SourceIntent & FollowingState;
type FollowingRecord = Readonly<Omit<SourceIntent, "confirmed"> & { confirmed?: Readonly<SourceIntent["confirmed"]> } & FollowingState>;
type WaitingSource = Extract<FollowingRecord, { state: "waiting" }>;

type NamedSource = Pick<WatchActivity, "id" | "roomId" | "userId" | "predecessor">;

function matchingAnchor(next: NamedSource, id: string, prior: Intent | undefined) {
  const anchor = prior?.confirmed;
  if (anchor && next.predecessor?.id === id && next.predecessor.kind === anchor.kind
    && next.roomId === prior.roomId && next.userId === anchor.userId) return anchor;
}

export function canFollowInRoom(state: ChannelSnapshot, roomId: string): boolean {
  return state.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.available);
}

export class SourceFollowing {
  private readonly intents = new Map<string, Intent>();
  private cachedWaitingIds: ReadonlySet<string> = new Set();

  constructor(
    private readonly isWatching: (id: string) => boolean,
    private readonly hasPlayer: (id: string) => boolean,
    private readonly hasCandidate: (id: string) => boolean,
    private readonly isLocalScreen: (id: string, sessionId: string) => boolean = () => false,
  ) {}

  current(id: string): FollowingRecord | undefined { return this.intents.get(id); }
  entries(): IterableIterator<[string, FollowingRecord]> { return this.intents.entries(); }

  recoveringViews() {
    return new Map([...this.intents].flatMap(([id, intent]) => intent.confirmed?.recovery === "session"
        ? [[id, { roomId: intent.roomId, kind: intent.confirmed.kind }] as const] : []));
  }
  waitingIds(): ReadonlySet<string> {
    const next = new Set([...this.waitingSources()].map(([id]) => id));
    if (next.size === this.cachedWaitingIds.size) {
      let same = true;
      for (const id of next) if (!this.cachedWaitingIds.has(id)) { same = false; break; }
      if (same) return this.cachedWaitingIds;
    }
    this.cachedWaitingIds = next;
    return next;
  }

  /** Asked for a source nothing plays here. Once it is gone: a followed record ends, and one the page left stays until the room names neither it nor a successor, taking no routes further. */
  retireIfGone(id: string, state: ChannelSnapshot): void {
    if (state.watchActivities.some(activity => activity.id === id)) return;
    const follow = this.intents.get(id)!;
    if (follow.state === "followed" && !follow.confirmed) this.intents.delete(id);
    else delete follow.routes;
  }
  triedFallback(taken: ReadonlySet<WatchMode>, mode: WatchMode): void {
    (taken as Set<WatchMode>).add(mode);
  }
  decline(id: string, roomId: string, keepPredecessor: boolean): boolean {
    if (this.intents.get(id)?.state === "left") return false;
    if (keepPredecessor) this.intents.set(id, { roomId, state: "left" });
    else this.leave(id, roomId);
    return true;
  }
  release(readmit: boolean): void {
    for (const [id, intent] of this.intents) {
      if (!readmit || !intent.confirmed) this.intents.delete(id);
      else intent.confirmed.recovery = "session";
    }
  }
  expireRoomRecovery(missing: ReadonlySet<string>): void {
    for (const [id, intent] of this.intents) {
      if (intent.confirmed?.recovery === "session" && missing.has(intent.roomId)) this.intents.delete(id);
    }
  }
  *waitingSources(): Generator<[string, WaitingSource]> {
    for (const [id, value] of this.intents) if (value.state === "waiting") yield [id, value];
  }
  waitingFor(id: string): WaitingSource | undefined {
    const value = this.intents.get(id);
    return value?.state === "waiting" ? value : undefined;
  }
  observeSnapshot(state: ChannelSnapshot, previous: ChannelSnapshot | undefined) {
    if (previous && state.channel.id !== previous.channel.id) this.intents.clear();
    this.confirmViewIntents(state);
    // A named predecessor never returns: a declined source that is neither present nor named is settled.
    for (const [id, { roomId, state: kind }] of this.intents) {
      if (kind === "left" && canFollowInRoom(state, roomId) && !state.watchActivities.some(next => next.id === id || next.predecessor?.id === id)
        && !state.publications.some(next => next.id === id || next.kind === "screen" && next.predecessor?.id === id)) this.unleave(id);
    }
    const left = (id: string) => this.intents.get(id)?.state === "left";
    const declined = (next: { id: string; predecessor?: { id: string } }) => left(next.id) || !!next.predecessor && left(next.predecessor.id);
    const nextScreens: ChannelPublication[] = [], nextWatches: WatchActivity[] = [];
    const matches: [NonNullable<Intent["confirmed"]>, string][] = [];
    for (const next of [...state.publications, ...state.watchActivities]) {
      // Either endpoint can return without the old subscription. Only a new confirmation arms another return.
      if (!("kind" in next) || next.kind === "screen") {
        const prior = this.intents.get(next.id);
        if (prior?.confirmed?.recovery && prior.confirmed.kind === ("kind" in next ? "screen" : "watch") &&
          prior.roomId === next.roomId && prior.confirmed.userId === next.userId &&
          canFollowInRoom(state, next.roomId) && !declined(next)) {
          delete prior.confirmed.recovery;
          if ("kind" in next) {
            delete prior.confirmed;
            if (!this.isWatching(next.id) && !state.subscriptions.includes(next.id)) nextScreens.push(next);
          } else if (!this.hasPlayer(next.id) && !this.hasCandidate(next.id) && !state.watchSubscriptions.some(sub => sub.id === next.id)) {
            this.intents.set(next.id, { roomId: next.roomId, state: "waiting", preference: prior.routes ? undefined : prior.preference,
              priorMode: prior.confirmed.mode ?? "direct", browser: canWatchInBrowser(next.source) });
            nextWatches.push(next);
          }
          continue;
        }
      }
      if (!("predecessor" in next) || !next.predecessor) continue;
      const id = next.predecessor.id;
      const anchor = matchingAnchor(next, id, this.intents.get(id));
      if (!anchor || !canFollowInRoom(state, next.roomId) || declined(next)) continue;
      if ("kind" in next) {
        if (next.kind !== "screen" || this.isWatching(next.id) || state.subscriptions.includes(next.id)) continue;
        nextScreens.push(next);
      } else {
        if (this.hasPlayer(next.id) || this.hasCandidate(next.id) || this.waitingFor(next.id)
          || state.watchSubscriptions.some(sub => sub.id === next.id)) continue;
        nextWatches.push(next);
      }
      matches.push([anchor, next.id]);
    }
    for (const [anchor, successor] of matches) anchor.successor = successor;
    for (const next of nextWatches) {
      if (this.waitingFor(next.id)) continue;
      const predecessor = next.predecessor!;
      // The receiving method is the person's choice: carry it from the source this page watched, through any successor still pending.
      let prior: WaitingSource | undefined;
      for (const [id, waiting] of this.waitingSources()) {
        if (id === predecessor.id || waiting.predecessor?.id === predecessor.id) { prior = waiting; break; }
      }
      const source = this.intents.get(predecessor.id);
      const preference = prior ? prior.preference : source?.routes ? undefined : source?.preference;
      const priorMode = prior?.priorMode ?? previous?.watchSubscriptions.find(sub => sub.id === predecessor.id)?.mode ?? source?.confirmed?.mode ?? "direct";
      // A successor starts with no routes of its own, after the sources already waiting.
      this.intents.delete(next.id);
      this.intents.set(next.id, { roomId: next.roomId, state: "waiting", preference, predecessor, priorMode, browser: canWatchInBrowser(next.source) });
    }
    return { nextScreens, nextWatches, declined };
  }
  private confirmViewIntents(state: ChannelSnapshot): void {
    const remember = (source: { id: string; roomId: string; userId: string }, kind: "screen" | "watch", mode?: WatchMode) => {
      const intent = this.intents.get(source.id) ?? { roomId: source.roomId, state: "followed" as const };
      if (intent.state === "left") return;
      for (const [id, prior] of this.intents) if (prior.confirmed?.successor === source.id) this.intents.delete(id);
      intent.confirmed = { kind, userId: source.userId, mode };
      if (!this.intents.has(source.id)) this.intents.set(source.id, intent);
    };
    for (const publication of state.publications) if (publication.kind === "screen" && this.isWatching(publication.id)
      && state.subscriptions.includes(publication.id) && !this.isLocalScreen(publication.id, publication.sessionId)) remember(publication, "screen");
    for (const activity of state.watchActivities) {
      const mode = state.watchSubscriptions.find(subscription => subscription.id === activity.id)?.mode;
      if (mode && (this.hasPlayer(activity.id) || this.hasCandidate(activity.id) || this.waitingFor(activity.id))) remember(activity, "watch", mode);
    }
    for (const [id, intent] of this.intents) {
      const anchor = intent.confirmed;
      if (!anchor) continue;
      const room = state.channel.rooms.find(room => room.id === intent.roomId);
      if (room ? !can(room, "read") : anchor.recovery !== "session") { delete intent.confirmed; continue; }
      const sources = anchor.kind === "screen" ? state.publications : state.watchActivities;
      const subscribed = anchor.kind === "screen" ? state.subscriptions.includes(id) : state.watchSubscriptions.some(value => value.id === id);
      const named = [...state.publications, ...state.watchActivities].some(source => matchingAnchor(source, id, intent));
      if (anchor.recovery || subscribed || named) continue;
      const present = sources.some(source => source.id === id);
      if (!present && !anchor.successor && anchor.kind === "screen" && this.isWatching(id)) {
        // A waiting tile keeps this choice without keeping the room open or claiming the producer is reconnecting.
        anchor.recovery = "screen";
      } else if (room?.available && (!anchor.successor || present)) delete intent.confirmed;
    }
  }
  /** The page chooses a route for the source by itself, which sets aside the person's choice until they switch. */
  takeRoute(id: string, roomId: string, route: WatchMode): void {
    const value = this.intents.get(id);
    if (value) value.routes = new Set([route]);
    else this.intents.set(id, { roomId, state: "followed", routes: new Set([route]) });
  }
  /** A switch the person made succeeded: the route is theirs, and the page stops choosing for the source. */
  preferRoute(id: string, mode: WatchMode, roomId: string | undefined): void {
    const value = this.intents.get(id);
    if (value) {
      value.preference = mode;
      delete value.routes;
    } else if (roomId) this.intents.set(id, { roomId, state: "followed", preference: mode });
  }
  /**
   * A wait ends when its activity is gone, its room can no longer be followed, the room took back a subscription this
   * page had, or a browser successor is both joined and playing here. The caller passes what it has just read.
   */
  settleWait(id: string, waiting: WaitingSource, seen: { present: boolean; joined: boolean; playing: boolean },
    state: ChannelSnapshot, previous: ChannelSnapshot | undefined): boolean {
    if (seen.present && canFollowInRoom(state, waiting.roomId) && (seen.joined || !previous?.watchSubscriptions.some(sub => sub.id === id))
      && !(waiting.browser && seen.joined && seen.playing)) return false;
    this.stopWaiting(id, waiting);
    return true;
  }
  /** A successor no longer waits: what the page or the person chose for it stays while it is followed. */
  stopWaiting(id: string, { roomId, preference, routes }: WaitingSource): void {
    const confirmed = this.intents.get(id)?.confirmed;
    if (preference || routes || confirmed) this.intents.set(id, { roomId, state: "followed", preference, routes, confirmed });
    else this.intents.delete(id);
  }
  leave(id: string, roomId: string): void {
    for (const [oldId, intent] of this.intents) if (intent.roomId === roomId && intent.confirmed?.successor === id) this.intents.delete(oldId);
    this.intents.set(id, { roomId, state: "left" });
  }
  /** This page follows a source it left again, or the room no longer names it. */
  unleave(id: string): void {
    const value = this.intents.get(id);
    if (value?.state !== "left") return;
    if (value.routes) this.intents.set(id, { roomId: value.roomId, state: "followed", routes: value.routes });
    else this.intents.delete(id);
  }
}
