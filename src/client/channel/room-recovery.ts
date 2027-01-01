import { RECOVERY_MS } from "../../shared/core-limits";
import { BRIEF_LOSS_MS } from "../ui/long-wait";
import { ChannelCommandRejected } from "./channel-requests";
import { can, refusesReading, type ChannelRoom, type ChannelSnapshot, type ViewSource } from "./protocol";
import { listedRoom, roomsById } from "./routing-snapshot";
import type { ChannelView } from "./types";

interface Source { id: string; roomId: string; sessionId: string; kind?: string; predecessor?: ViewSource }

/** Whether the room's writer has answered this reader. Older channels omit unanswered, but a summary still lacks the
 *  writer's lineage. */
function answers(room: ChannelRoom | undefined): boolean {
  return !!room?.available && !room.unanswered && !!room.historyLineage;
}

/** Each session has one voice per room. Its publication ID changes with the writer. */
export function voiceKey({ roomId, sessionId }: Pick<Source, "roomId" | "sessionId">): string {
  return `${roomId}/${sessionId}`;
}

/** What room recovery uses from the session, which keeps the connection, the authority snapshot and the view. */
export interface RoomRecoveryPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  /** The connection now carrying the session: an admission holds only on the connection that confirmed it. */
  socket(): WebSocket | null;
  subscribe(listener: () => void): () => void;
  /** The waits for these rooms, if any, expired: the session stops following sources there and returns the state to publish. */
  expired(ids: ReadonlySet<string>): ChannelSnapshot | null;
  downloads(): { advanceRecovery(now: number, answered?: ReadonlyMap<string, number>): number };
  patch(patch: Partial<Pick<ChannelView, "recoveringRooms" | "state">>): void;
}

/**
 * The rooms this page waits for until their writers return, after a new session or a new writer, and the
 * admission of the sources it kept for them. It owns each room's deadline and the one timer behind them; the
 * writer's answer to this session, the deadline or the session's release ends a wait. It also says how the page shows
 * a room whose writer has not answered, however long that takes, and that a room which was lost looks as it did for
 * BRIEF_LOSS_MS, with its people and its shares, and for as long again once it is back, while those return one by one.
 */
export class RoomRecovery {
  /** Each awaited room with the end of its wait. */
  private readonly roomRecoveries = new Map<string, number>();
  /** Each room lost, or back, within the last BRIEF_LOSS_MS, with the end of that. */
  private readonly returning = new Map<string, number>();
  private downloadDue = Infinity;
  private roomRecoveryTimer?: { timer: ReturnType<typeof setTimeout>; due: number };
  private readonly copies = new Map<string, { lineage: string; creator: string }>();

  constructor(private readonly session: RoomRecoveryPort) {}

  /** Whether the room was lost, or came back, within the last BRIEF_LOSS_MS. */
  settling(roomId: string): boolean {
    return this.returning.has(roomId);
  }

  /** Whether the page still waits for this room's writer to return. */
  waiting(roomId: string): boolean {
    return this.roomRecoveries.has(roomId);
  }

  /** The rooms as the page shows them. A room this person could read stays as it was, offline, until its writer answers
      or the room ends. One missing from a new session's list stays while the page waits for it. */
  project(rooms: ChannelRoom[], shown: readonly ChannelRoom[] = []): ChannelRoom[] {
    if (!shown.length || (!this.roomRecoveries.size && !this.returning.size && rooms.every(room => can(room, "read") || refusesReading(room)))) return rooms;
    // A waiting row preserves the reader's place. Only the current list can supply other rights and members.
    const kept = (room: ChannelRoom, current?: ChannelRoom): ChannelRoom => ({
      ...room, can: ["read", ...(current?.can ?? [])], members: current?.members,
      available: false, reading: false, delivery: undefined, historyLineage: undefined, offlineReason: undefined,
      unanswered: undefined, returning: undefined, participantSessionIds: [], fileActivity: [], fileAvailability: undefined,
    });
    // A new writer lists the people again one by one, as each page reaches it.
    const still = (room: ChannelRoom, old: ChannelRoom | undefined): ChannelRoom => old && this.returning.has(room.id) && can(room, "read")
      ? { ...room, returning: true, participantSessionIds: [...new Set([...old.participantSessionIds, ...room.participantSessionIds])] } : room;
    const previous = new Map<string, ChannelRoom>();
    for (const room of shown) if (can(room, "read") && !previous.has(room.id)) previous.set(room.id, room);
    const result: ChannelRoom[] = [];
    let cursor = 0;
    const append = () => {
      const room = rooms[cursor++], old = previous.get(room.id);
      result.push(still(!old || can(room, "read") || refusesReading(room) ? room : kept(old, room), old));
    };
    // Insert absent rooms at their former indices without repeatedly shifting the remaining rows.
    if (this.roomRecoveries.size) {
      const current = roomsById(rooms);
      shown.forEach(({ id }, index) => {
        const old = previous.get(id);
        if (!old || !this.waiting(id) || current.has(id)) return;
        while (cursor < rooms.length && result.length < index) append();
        result.push(still(kept(old), old));
      });
    }
    while (cursor < rooms.length) append();
    return result;
  }

  /** The shares of a lost room as the page shows them: each stays until the room lists it, or what takes its place. One
      whose sharer left the site is gone, and so is one that ends after the room is back. This page's own capture runs on,
      so its share stays for as long as the page keeps it for the room. */
  projectShares<T extends Source & { returning?: true }>(
    { channel, sessions }: ChannelSnapshot, listed: readonly T[], shown: readonly T[], own?: (id: string) => boolean): T[] {
    const rooms = roomsById(channel.rooms);
    const named = new Set(listed.flatMap(({ id, predecessor }) => predecessor ? [id, predecessor.id] : [id]));
    const voices = new Set(listed.filter(share => share.kind === "voice").map(voiceKey));
    const kept = shown.filter(share => !named.has(share.id) && !(share.kind === "voice" && voices.has(voiceKey(share)))
      && (!answers(rooms.get(share.roomId)) || !!share.returning && can(rooms.get(share.roomId), "read"))
      && (own?.(share.id) || this.returning.has(share.roomId) && sessions.some(session => session.id === share.sessionId)));
    return [...listed, ...kept.map(share => ({ ...share, returning: true as const }))];
  }

  /** Keep the call while a new writer lists its participants. Once this writer has listed someone,
   *  their subsequent omission means they left. */
  projectVoice(state: ChannelSnapshot, shown: ChannelSnapshot | null, previous?: ChannelSnapshot): ChannelSnapshot["voice"] {
    if (!this.returning.size || !shown?.voice.length) return state.voice;
    const listed = new Set(state.voice.map(voiceKey));
    const sessions = new Set(state.sessions.map(({ id }) => id));
    for (const member of previous?.voice ?? []) {
      const room = listedRoom(state, member.roomId);
      if (answers(room) && room?.delivery && room.delivery.bindingId === listedRoom(previous, member.roomId)?.delivery?.bindingId)
        listed.add(voiceKey(member));
    }
    return [...state.voice, ...shown.voice.filter(member => this.settling(member.roomId)
      && sessions.has(member.sessionId) && !listed.has(voiceKey(member)))];
  }

  retained(roomId: string, id: string, kind: "screen" | "voice"): boolean {
    return this.session.snapshot()?.publications.some(publication => publication.roomId === roomId && publication.id === id
      && publication.kind === kind && publication.sessionId === this.session.view().sessionId) === true;
  }

  async admit(roomId: string, signal: AbortSignal, attempt: (current: () => boolean) => Promise<void>): Promise<void> {
    for (;;) {
      const binding = await this.waitForRoomAdmission(roomId, signal);
      signal.throwIfAborted();
      const socket = this.session.socket();
      const current = () => {
        const room = listedRoom(this.session.snapshot(), roomId);
        return this.session.socket() === socket && this.session.view().connection === "connected" &&
          !!room?.available && can(room, "read") && room.delivery?.bindingId === binding;
      };
      if (!current()) continue;
      try {
        await attempt(current);
        signal.throwIfAborted();
        if (current()) return;
      } catch (error) {
        signal.throwIfAborted();
        if (current() || error instanceof ChannelCommandRejected) throw error;
      }
    }
  }

  /** Reconcile only the room's own history. An offline projection temporarily
   * omits its lineage. A missing row at a fresh Welcome can precede registration. */
  update(rooms: ReadonlyMap<string, ChannelRoom>, previous: ReadonlyMap<string, ChannelRoom> | undefined,
    sessionId: string, prior?: readonly ChannelRoom[]) {
    const now = performance.now(), lost = new Set<string>(), retired = new Set<string>();
    const waits = this.roomRecoveries, answered = new Map<string, number>();
    if (this.downloadDue <= now) this.downloadDue = this.session.downloads().advanceRecovery(now);
    const wait = (id: string) => {
      if (!waits.has(id)) waits.set(id, now + RECOVERY_MS);
    };
    // Entries stay in the order they end in.
    const settle = (id: string) => {
      this.returning.delete(id);
      this.returning.set(id, now + BRIEF_LOSS_MS);
    };
    for (const room of prior ?? []) if (can(room, "read")) wait(room.id);
    for (const before of prior ?? previous?.values() ?? []) {
      const room = rooms.get(before.id);
      if (answers(before) && can(before, "read") && !answers(room) && (room || prior)) settle(before.id);
    }
    for (const [id, before] of previous ?? []) {
      const room = rooms.get(id), writer = before.delivery;
      if (!room) retired.add(id);
      else if (writer && writer.hostSessionId !== sessionId && can(before, "read")
        && (room.delivery ? writer.bindingId !== room.delivery.bindingId : !room.available)) {
        lost.add(id);
        wait(id);
      }
    }
    // A background tab can receive a snapshot before its overdue timer runs.
    for (const [id, due] of waits) if (due <= now) retired.add(id);
    this.endReturns(now);
    for (const [id, room] of rooms) {
      if (!room.available) {
        // A disconnected writer can still have a live binding. Expiry has already spent its recovery window.
        if (refusesReading(room) || room.offlineReason === "expired" || room.offlineReason === "paused" || room.offlineReason === "replaced")
          retired.add(id);
        continue;
      }
      const copy = this.copies.get(id), lineage = room.historyLineage;
      const readable = can(room, "read");
      if (room.unanswered || readable && !lineage) continue;
      if (!readable || copy && (copy.lineage !== lineage || copy.creator !== room.creatorId)
          || waits.has(id) && !copy) retired.add(id);
      if (readable && lineage) this.copies.set(id, { lineage, creator: room.creatorId });
      else this.copies.delete(id);
      const due = waits.get(id);
      if (due !== undefined && !retired.has(id)) {
        answered.set(id, due);
        settle(id);
      }
      waits.delete(id);
    }
    for (const id of retired) {
      waits.delete(id);
      this.returning.delete(id);
      if (!rooms.get(id)?.available) this.copies.delete(id);
    }
    this.scheduleRoomRecovery();
    return { lost, retired, recoveringRooms: this.awaited(), answered };
  }

  /** Called after the file owner has processed the new writer and its first plan. */
  trackDownloads(answered: ReadonlyMap<string, number>): void {
    if (!answered.size && this.downloadDue === Infinity) return;
    this.downloadDue = this.session.downloads().advanceRecovery(performance.now(), answered);
    this.scheduleRoomRecovery();
  }

  /** Rooms whose loss has lasted look offline from now on. Returns whether there were any. */
  private endReturns(now: number): boolean {
    const before = this.returning.size;
    for (const [id, due] of this.returning) {
      if (due > now) break;
      this.returning.delete(id);
    }
    return this.returning.size < before;
  }

  private awaited(): ReadonlySet<string> | undefined {
    return this.roomRecoveries.size ? new Set(this.roomRecoveries.keys()) : undefined;
  }

  private scheduleRoomRecovery(): void {
    // Deadlines are inserted in time order. Each room keeps its original
    // deadline across disconnects, even as other rooms start a new wait.
    const recoveries = this.roomRecoveries;
    const first = Math.min(recoveries.values().next().value ?? Infinity, this.returning.values().next().value ?? Infinity, this.downloadDue);
    if (this.roomRecoveryTimer?.due === first) return;
    clearTimeout(this.roomRecoveryTimer?.timer);
    if (first === Infinity) {
      this.roomRecoveryTimer = undefined;
      return;
    }
    this.roomRecoveryTimer = { due: first, timer: setTimeout(() => {
      this.roomRecoveryTimer = undefined;
      const now = performance.now(), expired = new Set<string>();
      if (this.downloadDue <= now) this.downloadDue = this.session.downloads().advanceRecovery(now);
      for (const [id, due] of recoveries) {
        if (due > now) break;
        recoveries.delete(id);
        this.copies.delete(id);
        expired.add(id);
      }
      const settled = this.endReturns(now);
      this.scheduleRoomRecovery();
      if (!expired.size && !settled) return;
      const state = this.session.expired(expired);
      this.session.patch({ recoveringRooms: this.awaited(), state });
    }, Math.ceil(first - performance.now())) };
  }

  private waitForRoomAdmission(roomId: string, signal: AbortSignal): Promise<string> {
    const waitingForWriter = this.waiting(roomId);
    return new Promise((resolve, reject) => {
      const finish = (binding?: string, error?: unknown) => {
        unsubscribe();
        signal.removeEventListener("abort", abort);
        if (binding) resolve(binding); else reject(error);
      };
      const abort = () => finish(undefined, signal.reason);
      const check = () => {
        const state = this.session.snapshot();
        if (!state) return;
        if (this.waiting(roomId)) return;
        const room = listedRoom(state, roomId);
        // When the wait expires the page already shows the room as gone or offline.
        if (!room?.available && waitingForWriter) return finish(undefined, new DOMException("Room did not return", "AbortError"));
        if (this.session.view().connection !== "connected") return;
        if (!room || room.available && !can(room, "read")) finish(undefined, new Error("room_unavailable"));
        else if (room.available && room.delivery) finish(room.delivery.bindingId);
      };
      const unsubscribe = this.session.subscribe(check);
      if (signal.aborted) abort();
      else { signal.addEventListener("abort", abort, { once: true }); check(); }
    });
  }

  release(): void {
    this.roomRecoveries.clear();
    this.returning.clear();
    this.downloadDue = Infinity;
    this.copies.clear();
    clearTimeout(this.roomRecoveryTimer?.timer);
    this.roomRecoveryTimer = undefined;
    if (this.session.view().recoveringRooms) this.session.patch({ recoveringRooms: undefined });
  }
}
