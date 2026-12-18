import { ChannelCommandRejected, roomRequestTimeout } from "./channel-requests";
import { can, type ChannelSnapshot } from "./protocol";
import type { ChannelView } from "./types";

/** What room recovery uses from the session, which keeps the connection, the authority snapshot and the view. */
export interface RoomRecoveryPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  /** The connection now carrying the session: an admission holds only on the connection that confirmed it. */
  socket(): WebSocket | null;
  subscribe(listener: () => void): () => void;
  /** The waits for these rooms expired: the session stops following sources there and returns the state to publish. */
  expired(ids: ReadonlySet<string>): ChannelSnapshot | null;
  patch(patch: Partial<Pick<ChannelView, "recoveringRooms" | "state">>): void;
}

/**
 * The rooms a readmitted session waits for until their writers return, and the admission of the
 * sources it kept for them. It owns each room's deadline and the one timer behind them; a room row,
 * the deadline or the session's release ends a wait.
 */
export class RoomRecovery {
  private readonly roomRecoveries = new Map<string, { due: number; name: string }>();
  private roomRecoveryTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly session: RoomRecoveryPort) {}

  /** Whether the page still waits for this room's writer to return. */
  waiting(roomId: string): boolean {
    return !!this.session.view().recoveringRooms?.has(roomId);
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
      const current = () => this.session.socket() === socket && this.session.view().connection === "connected" &&
        this.session.snapshot()?.channel.rooms.some(room => room.id === roomId && room.available && can(room, "read") && room.delivery?.bindingId === binding) === true;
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

  update(state: ChannelSnapshot, previous?: ChannelSnapshot["channel"]["rooms"]): ReadonlyMap<string, string> | undefined {
    const recoveries = this.roomRecoveries;
    if (!recoveries.size && !previous?.length) return;
    if (previous) {
      const due = performance.now() + roomRequestTimeout;
      for (const room of previous) {
        if (can(room, "read") && !recoveries.has(room.id)) recoveries.set(room.id, { due, name: room.name });
      }
    }
    // An explicit room row, including a read denial, always replaces the wait.
    for (const room of state.channel.rooms) recoveries.delete(room.id);
    if (!recoveries.size) {
      clearTimeout(this.roomRecoveryTimer);
      this.roomRecoveryTimer = undefined;
      return;
    }
    this.scheduleRoomRecovery();
    return !previous && this.session.view().recoveringRooms?.size === recoveries.size ? this.session.view().recoveringRooms : this.recoveringNames();
  }

  private recoveringNames(): ReadonlyMap<string, string> {
    return new Map([...this.roomRecoveries].map(([id, { name }]) => [id, name]));
  }

  private scheduleRoomRecovery(): void {
    // Deadlines are inserted in time order. Each room keeps its original
    // deadline across disconnects, even as other rooms start a new wait.
    const recoveries = this.roomRecoveries;
    const first = recoveries.values().next().value?.due;
    if (first === undefined || this.roomRecoveryTimer !== undefined) return;
    this.roomRecoveryTimer = setTimeout(() => {
      this.roomRecoveryTimer = undefined;
      const now = performance.now(), expired = new Set<string>();
      for (const [id, { due }] of recoveries) {
        if (due > now) break;
        recoveries.delete(id);
        expired.add(id);
      }
      this.scheduleRoomRecovery();
      if (!expired.size) return;
      const state = this.session.expired(expired);
      this.session.patch({ recoveringRooms: recoveries.size ? this.recoveringNames() : undefined, state });
    }, Math.ceil(first - performance.now()));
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
        const room = state.channel.rooms.find(value => value.id === roomId);
        if (!room && this.waiting(roomId)) return;
        // When the wait expires the page already reports the lost selection.
        if (!room && waitingForWriter) return finish(undefined, new DOMException("Room did not return", "AbortError"));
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
    clearTimeout(this.roomRecoveryTimer);
    this.roomRecoveryTimer = undefined;
    if (this.session.view().recoveringRooms) this.session.patch({ recoveringRooms: undefined });
  }
}
