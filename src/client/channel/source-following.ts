import { shareGroups, shareTitleKey, type ShareGroup } from "./presentation";
import { RECOVERY_MS } from "../../shared/core-limits";
import { canWatchInBrowser } from "./watch-embed-source";
import { can, readableRoom, type ChannelPublication, type ChannelSnapshot, type ViewSource, type WatchActivity, type WatchMode } from "./protocol";

/** The sound a person set for a picture they watch. A level above 1 is a boost. */
export interface SourceSound { level: number; muted: boolean }

/**
 * What this page intends toward one watch source or screen publication: to follow it once it can, to follow it, or
 * to stay away. The confirmed subscription stays the room's, read from its snapshot, and player readiness stays Stage's.
 *
 * A new wait is a new record, so a failed join declines only the wait it started from.
 */
interface SourceIntent {
  roomId: string;
  /** The last confirmed source session and title group outlive the source. */
  confirmed?: { kind: ViewSource["kind"]; userId: string; sessionId: string; seen: ShareGroup; mode?: WatchMode; successor?: ViewSource; recovery?: "session" | "source"; sourceDue?: number };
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
  | { state: "waiting"; predecessor?: Readonly<ViewSource>; priorMode: WatchMode; browser: boolean }
  | { state: "followed" | "left" };
type Intent = SourceIntent & FollowingState;
type FollowingRecord = Readonly<Omit<SourceIntent, "confirmed"> & { confirmed?: Readonly<SourceIntent["confirmed"]> } & FollowingState>;
type WaitingSource = Extract<FollowingRecord, { state: "waiting" }>;

/** A followed source the room no longer lists, while nothing this page joins takes its place. `returning`: it can still come back with its room. */
export interface MissingSource extends ViewSource { roomId: string; userId: string; seen: ShareGroup; returning: boolean }

type NamedSource = Pick<WatchActivity, "id" | "roomId" | "userId" | "predecessor">;

/** The confirmed follow a source continues, named by its own id or by a successor that was gone before this page confirmed it. */
function matchingAnchor(next: NamedSource, id: string, prior: Intent | undefined) {
  const anchor = prior?.confirmed, named = next.predecessor;
  if (!anchor || !named || next.roomId !== prior.roomId || next.userId !== anchor.userId) return;
  if (named.id === id ? named.kind === anchor.kind
    : named.id === anchor.successor?.id && named.kind === anchor.successor.kind) return anchor;
}

export function canFollowInRoom(state: ChannelSnapshot, roomId: string): boolean {
  return !!readableRoom(state.channel.rooms, roomId)?.available;
}

export class SourceFollowing {
  private readonly intents = new Map<string, Intent>();
  /** Outlives the player, which a retry, a route change or a reconnect replaces. It ends when the person leaves the source. */
  private readonly sounds = new Map<string, { sound: SourceSound; roomId?: string; userId?: string; kind?: ViewSource["kind"] }>();

  constructor(
    private readonly isWatching: (id: string) => boolean,
    private readonly hasPlayer: (id: string) => boolean,
    private readonly hasCandidate: (id: string) => boolean,
    private readonly isLocalScreen: (id: string, sessionId: string) => boolean = () => false,
  ) {}

  current(id: string): FollowingRecord | undefined { return this.intents.get(id); }
  entries(): IterableIterator<[string, FollowingRecord]> { return this.intents.entries(); }
  sound(id: string): SourceSound | undefined { return this.sounds.get(id)?.sound; }
  setSound(id: string, sound: SourceSound): void {
    const prior = this.sounds.get(id), intent = this.intents.get(id);
    if (intent?.state === "left") return;
    if (prior) prior.sound = sound;
    else this.sounds.set(id, { sound, roomId: intent?.roomId, userId: intent?.confirmed?.userId, kind: intent?.confirmed?.kind });
  }

  /** The confirmed follows this state shows nothing for. Each stays until the person leaves it, a successor is confirmed or its room is lost. */
  missingSources(state: ChannelSnapshot): MissingSource[] {
    const listed = ({ id, kind }: ViewSource) => (kind === "screen" ? state.publications : state.watchActivities).some(source => source.id === id);
    const joining = this.waitingPages();
    return [...this.intents].flatMap(([id, { roomId, confirmed }]) => {
      if (!confirmed) return [];
      const { kind, userId, seen, successor, recovery } = confirmed;
      return listed({ id, kind }) || successor && listed(successor) && joining.has(successor.id) ? []
        : [{ id, kind, roomId, userId, seen, returning: recovery === "session" }];
    });
  }
  /** The sources this page is about to follow. One taking another's place points to the last confirmed source, even across several attempts. */
  waitingPages(): ReadonlyMap<string, ViewSource | undefined> {
    const next = new Map<string, ViewSource | undefined>();
    for (const [id] of this.waitingSources()) next.set(id, undefined);
    for (const [id, { confirmed }] of this.intents) {
      const target = confirmed?.successor;
      // A screen has no waiting record of its own: its anchor holds it until the room confirms it.
      if (confirmed && target && (target.kind === "screen" || next.has(target.id))) next.set(target.id, { id, kind: confirmed.kind });
    }
    return next;
  }

  /** Asked for a source nothing plays here. Once it is gone: a followed record ends, and one the page left stays until the room names neither it nor a successor, taking no routes further. */
  retireIfGone(id: string, state: ChannelSnapshot): void {
    if (state.watchActivities.some(activity => activity.id === id)) return;
    const follow = this.intents.get(id)!;
    if (follow.state === "followed" && !follow.confirmed) this.intents.delete(id);
    else delete follow.routes;
  }
  /** The page takes a further route after one that failed, unless the person has chosen one meanwhile. */
  triedFallback(id: string, mode: WatchMode): void {
    const value = this.intents.get(id);
    if (value?.routes) value.routes = new Set([...value.routes, mode]);
  }
  decline(id: string, roomId: string, keepPredecessor: boolean): boolean {
    if (this.intents.get(id)?.state === "left") return false;
    if (keepPredecessor) this.intents.set(id, { roomId, state: "left" });
    else this.leave(id, roomId);
    return true;
  }
  release(readmit: boolean): void {
    for (const [id, intent] of this.intents) if (!readmit || !intent.confirmed) this.intents.delete(id);
    if (!readmit) this.sounds.clear();
    this.awaitRooms();
  }
  /** The confirmed follows wait for their source to return under a new session or a new writer, in these rooms or in every
      one. A source that had ended before the room left stays ended. */
  awaitRooms(rooms?: ReadonlySet<string>): void {
    for (const { roomId, confirmed } of this.intents.values()) if (confirmed && confirmed.recovery !== "source" && (!rooms || rooms.has(roomId))) {
      confirmed.recovery = "session";
      delete confirmed.sourceDue;
    }
  }
  /** The first answer from each returning writer starts its missing sources' own wait. */
  sourceWait(state: ChannelSnapshot, now: number) {
    let due = Infinity, ended = false;
    for (const { roomId, confirmed } of this.intents.values()) {
      if (confirmed?.recovery !== "session" ||
        !state.channel.rooms.some(room => room.id === roomId && room.available && !room.unanswered)) continue;
      const deadline = confirmed.sourceDue ??= now + RECOVERY_MS;
      if (deadline > now) due = Math.min(due, deadline);
      else {
        confirmed.recovery = "source";
        delete confirmed.sourceDue;
        ended = true;
      }
    }
    return { due, ended };
  }
  expireRoomRecovery(missing: ReadonlySet<string>): void {
    for (const [id, value] of this.sounds) if (value.roomId && missing.has(value.roomId)) this.sounds.delete(id);
    for (const [id, intent] of this.intents) {
      if (missing.has(intent.roomId) && intent.confirmed) this.intents.delete(id);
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
    if (previous && state.channel.id !== previous.channel.id) { this.intents.clear(); this.sounds.clear(); }
    // A player can outlive its subscription while retrying. Keep the sound's owner across that gap.
    for (const [id, value] of this.sounds) {
      if (!value.kind && previous) {
        const source = previous.publications.find(p => p.kind === "screen" && p.id === id)
          ?? previous.watchActivities.find(w => w.id === id);
        if (source) Object.assign(value, { roomId: source.roomId, userId: source.userId, kind: "kind" in source ? "screen" : "watch" });
      }
      const room = state.channel.rooms.find(room => room.id === value.roomId);
      if (room?.available && !room.unanswered && !can(room, "read")) this.sounds.delete(id);
    }
    for (const next of [...state.publications, ...state.watchActivities]) {
      if (!("predecessor" in next) || !next.predecessor || !canFollowInRoom(state, next.roomId)
        || this.intents.get(next.id)?.state === "left") continue;
      const named = next.predecessor;
      const pending = matchingAnchor(next, named.id, this.intents.get(named.id))?.successor;
      const from = pending && this.sounds.has(pending.id) ? pending : named;
      const value = this.sounds.get(from.id);
      if (!value || value.roomId !== next.roomId || value.userId !== next.userId || value.kind !== from.kind || from.id === next.id) continue;
      if (!this.sounds.has(next.id)) this.sounds.set(next.id, { ...value, kind: "kind" in next ? "screen" : "watch" });
      this.sounds.delete(from.id);
    }
    this.confirmViewIntents(state);
    // A named predecessor never returns: a declined source that is neither present nor named is settled.
    for (const [id, { roomId, state: kind }] of this.intents) {
      if (kind === "left" && canFollowInRoom(state, roomId) && !state.watchActivities.some(next => next.id === id || next.predecessor?.id === id)
        && !state.publications.some(next => next.id === id || next.kind === "screen" && next.predecessor?.id === id)) this.unleave(id);
    }
    const left = (id: string) => this.intents.get(id)?.state === "left";
    const declined = (next: { id: string; predecessor?: { id: string } }) => left(next.id) || !!next.predecessor && left(next.predecessor.id);
    const nextScreens: ChannelPublication[] = [], nextWatches: WatchActivity[] = [];
    const pending = new Map<string, [string, Intent]>();
    for (const [id, intent] of this.intents) {
      if (intent.confirmed?.successor) pending.set(intent.confirmed.successor.id, [id, intent]);
    }
    const matches = new Map<string, Intent>();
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
      const namedId = next.predecessor.id;
      const [id, prior] = pending.get(namedId) ?? [namedId, this.intents.get(namedId)];
      if (!prior || !matchingAnchor(next, id, prior) || !canFollowInRoom(state, next.roomId) || declined(next)) continue;
      if ("kind" in next) {
        if (next.kind !== "screen" || this.isWatching(next.id) || state.subscriptions.includes(next.id)) continue;
        nextScreens.push(next);
      } else {
        if (this.hasPlayer(next.id) || this.hasCandidate(next.id) || this.waitingFor(next.id)
          || state.watchSubscriptions.some(sub => sub.id === next.id)) continue;
        nextWatches.push(next);
      }
      matches.set(next.id, prior);
    }
    for (const next of [...nextScreens, ...nextWatches]) {
      const anchor = matches.get(next.id)?.confirmed;
      if (anchor) anchor.successor = { id: next.id, kind: "kind" in next ? "screen" : "watch" };
    }
    for (const next of nextWatches) {
      if (this.waitingFor(next.id)) continue;
      const predecessor = next.predecessor!;
      // The receiving method is the person's choice: carry it from the source this page watched, through any successor still pending.
      let prior: WaitingSource | undefined;
      for (const [id, waiting] of this.waitingSources()) {
        if (id === predecessor.id || waiting.predecessor?.id === predecessor.id) { prior = waiting; break; }
      }
      const source = matches.get(next.id);
      const preference = prior ? prior.preference : source?.routes ? undefined : source?.preference;
      const priorMode = prior?.priorMode ?? previous?.watchSubscriptions.find(sub => sub.id === predecessor.id)?.mode ?? source?.confirmed?.mode ?? "direct";
      // A successor starts with no routes of its own, after the sources already waiting.
      this.intents.delete(next.id);
      this.intents.set(next.id, { roomId: next.roomId, state: "waiting", preference, predecessor, priorMode, browser: canWatchInBrowser(next.source) });
    }
    return { nextScreens, nextWatches, declined };
  }
  private confirmViewIntents(state: ChannelSnapshot): void {
    let groups: Map<string, ShareGroup> | undefined;
    const remember = (source: { id: string; roomId: string; userId: string; sessionId: string }, kind: "screen" | "watch", mode?: WatchMode) => {
      const intent = this.intents.get(source.id) ?? { roomId: source.roomId, state: "followed" as const };
      if (intent.state === "left") return;
      for (const [id, prior] of this.intents) if (prior.confirmed?.successor?.id === source.id) this.intents.delete(id);
      groups ??= shareGroups(state);
      const seen = groups.get(shareTitleKey(kind, source.id))!;
      intent.confirmed = { kind, userId: source.userId, sessionId: source.sessionId, seen, mode };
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
      if (anchor.recovery && (!room?.available || room.unanswered)) continue;
      if (!can(room, "read")) { delete intent.confirmed; continue; }
      if (anchor.kind === "screen" && !anchor.recovery && !anchor.successor && !this.isWatching(id)) {
        delete intent.confirmed;
        continue;
      }
      const sources = anchor.kind === "screen" ? state.publications : state.watchActivities;
      const subscribed = anchor.kind === "screen" ? state.subscriptions.includes(id) : state.watchSubscriptions.some(value => value.id === id);
      const named = [...state.publications, ...state.watchActivities].some(source => matchingAnchor(source, id, intent));
      if (subscribed || named) continue;
      const present = sources.some(source => source.id === id);
      // A picture retry temporarily withdraws the subscription without leaving the source.
      if (present && anchor.kind === "screen" && this.isWatching(id)) continue;
      if (anchor.recovery) {
        // End the wait for a departed sender when a new screen appears. Leave the choice to the viewer.
        if (anchor.recovery === "session" && anchor.kind === "screen" && !present
          && state.publications.some(p => p.kind === "screen" && !p.predecessor && p.roomId === intent.roomId
            && p.userId === anchor.userId && !anchor.seen.titles.some(t => t.key === shareTitleKey("screen", p.id)))
          && !state.sessions.some(s => s.id === anchor.sessionId)) {
          anchor.recovery = "source";
          delete anchor.sourceDue;
        }
        continue;
      }
      if (!present && (anchor.successor || (anchor.kind === "screen" ? this.isWatching(id) : this.hasPlayer(id) || this.waitingFor(id)))) {
        // A waiting tile keeps this choice without keeping the room open or claiming the producer is reconnecting.
        anchor.recovery = "source";
      } else if (room?.available) delete intent.confirmed;
    }
  }
  /** The page chooses a route for the source by itself, which sets aside the person's choice until they switch. */
  takeRoute(id: string, roomId: string, route: WatchMode): void {
    const value = this.intents.get(id);
    if (value) value.routes = new Set([route]);
    else this.intents.set(id, { roomId, state: "followed", routes: new Set([route]) });
  }
  /** A switch the person made succeeded: the route is theirs, and the page stops choosing for the source. */
  preferRoute(id: string, mode: WatchMode, roomId: string): void {
    const value = this.intents.get(id);
    if (value) {
      value.preference = mode;
      delete value.routes;
    } else this.intents.set(id, { roomId, state: "followed", preference: mode });
  }
  /**
   * A wait ends when its activity is gone, its room can no longer be followed, the room took back a subscription this
   * page had, or it plays here by the route the room joined it for. The caller passes what it has just read.
   */
  settleWait(id: string, waiting: WaitingSource, seen: { present: boolean; joined: boolean; playing: boolean },
    state: ChannelSnapshot, previous: ChannelSnapshot | undefined): boolean {
    if (seen.present && canFollowInRoom(state, waiting.roomId) && (seen.joined || !previous?.watchSubscriptions.some(sub => sub.id === id))
      && !seen.playing) return false;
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
    this.sounds.delete(id);
    const pending = this.intents.get(id)?.confirmed?.successor;
    if (pending) this.sounds.delete(pending.id);
    for (const [oldId, intent] of this.intents) if (intent.roomId === roomId && intent.confirmed?.successor?.id === id) this.intents.delete(oldId);
    this.intents.set(id, { roomId, state: "left" });
  }
  /** Whether this page already follows a source, or a source whose place it takes. */
  follows(id: string): boolean {
    return [...this.intents].some(([key, { confirmed }]) => confirmed && (key === id || confirmed.successor?.id === id));
  }
  /** The person has moved on to this source: they leave what its sharer ended beside it. */
  moveOn(id: string, state: ChannelSnapshot): void {
    const chosen = [...state.publications, ...state.watchActivities].find(source => source.id === id);
    for (const { id: ended, roomId, userId, returning } of this.missingSources(state))
      if (!returning && roomId === chosen?.roomId && userId === chosen.userId) this.leave(ended, roomId);
  }
  /** This page follows a source it left again, or the room no longer names it. */
  unleave(id: string): void {
    const value = this.intents.get(id);
    if (value?.state !== "left") return;
    if (value.routes) this.intents.set(id, { roomId: value.roomId, state: "followed", routes: value.routes });
    else this.intents.delete(id);
  }
}
