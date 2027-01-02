import type { HostedRoom } from "../../../crates/browser/src/hosting-contract";
import { roomRequestTimeout } from "./channel-requests";
import { listedRoom } from "./routing-snapshot";
import { loadRoomHosting, roomDatabaseName } from "./hosting";
import { abortable } from "../lib/abort-signal";
import type { ChannelCommand, ChannelSnapshot, RoomSummary } from "./protocol";
import { roomOpenFailure, type ChannelView, type RoomOpenFailure } from "./types";
import { debugError, debugEvent, debugOperation, debugSample, registerDebugCollector } from "../lib/debug";

type HostedWriter = {
  host: HostedRoom;
  bindingId?: string;
  registeredOn?: WebSocket | null;
  awaitingListing?: boolean;
  firstSync?: { started: number };
};
type Registration = { socket: WebSocket | null; writer: HostedWriter | undefined };

/** What hosting uses from the session, which keeps the connection, the request correlator and the view. */
export interface HostingSession {
  view(): ChannelView;
  /** The connection now carrying the session: a host's late result is dropped once it changes. */
  socket(): WebSocket | null;
  request(command: Extract<ChannelCommand, { type: "host_register" }>): Promise<void>;
  write(command: ChannelCommand): void;
  report(error: string): void;
  restoreChanged(): void;
  /** Publishes the stored rooms this Browser could not open, and why. */
  failures(failures: ReadonlyMap<string, RoomOpenFailure>): void;
}

/** A draft waits for the shared writer only as long as this session can
 *  still submit it. Losing one caller does not cancel another room's load. */
export async function prepareBrowserWriter(session: Pick<HostingSession, "view"> & {
  stale(check: () => void): { signal: AbortSignal; dispose(): void };
}, current: () => void) {
  const check = () => {
    current();
    if (session.view().state?.channel.hostingMode !== "lightweight") throw new Error("hosting_mode_unavailable");
  };
  const lifetime = session.stale(check);
  try {
    const runtime = await abortable(loadRoomHosting(), lifetime.signal);
    check();
    await abortable(runtime.initializeWriter(), lifetime.signal);
    check();
    return runtime;
  } finally { lifetime.dispose(); }
}

export async function browserRoomStorage(channelId: string, userId: string) {
  const runtime = await loadRoomHosting(), database = roomDatabaseName(channelId, userId);
  return {
    storedRoomIds: () => runtime.BrowserRoomHost.storedRoomIds(database),
    hasRoom: async (id: string) => (await runtime.BrowserRoomHost.storedRoomIds(database, id)).includes(id),
    openExisting: (id: string) => runtime.BrowserRoomHost.openExisting(database, id),
    open: (policy: string, beforeCreate: () => void) => runtime.BrowserRoomHost.open(database, policy, beforeCreate),
  };
}

/**
 * The rooms this Browser session hosts. It owns each open host and the binding the domain gave it,
 * the stored rooms it could not open, and the closing of retired hosts, which it awaits before it
 * opens rooms again.
 */
export class BrowserHosting {
  private readonly rooms = new Map<string, HostedWriter>();
  private readonly registrations = new Map<string, { owner: Registration; result: Promise<Error | undefined> }>();
  private failed: ReadonlyMap<string, RoomOpenFailure> = new Map();
  private cleanup: Promise<void> = Promise.resolve();
  private releaseDebug?: () => void;

  restoreFailure?: string;

  constructor(private readonly session: HostingSession) {}

  diagnosticState() {
    return {
      restoreFailure: this.restoreFailure ?? null,
      rooms: [...this.rooms].map(([roomId, { bindingId }]) => ({ roomId, bindingId: bindingId ?? null })),
      unavailable: [...this.failed].map(([roomId, reason]) => ({ roomId, reason })),
    };
  }

  private observe(): void {
    this.releaseDebug ??= registerDebugCollector("browser-hosting", async current => {
      debugSample("storage", "browser-hosting", () => this.diagnosticState());
      if (typeof navigator === "undefined" || !navigator.storage) return;
      const [estimate, persistence] = await Promise.allSettled([
        navigator.storage.estimate?.(), navigator.storage.persisted?.(),
      ]);
      if (!current()) return;
      debugSample("storage", "browser-capacity", () => ({ scope: "origin",
        usageBytes: estimate.status === "fulfilled" ? estimate.value?.usage ?? null : null,
        quotaBytes: estimate.status === "fulfilled" ? estimate.value?.quota ?? null : null,
        persisted: persistence.status === "fulfilled" ? persistence.value ?? null : null,
      }));
      for (const [collector, result] of [["estimate", estimate], ["persisted", persistence]] as const) {
        if (result.status === "rejected") debugError("storage", "collector-failed", result.reason, { collector });
      }
    });
  }

  /** The host of this room; when a binding is given, only while it serves that binding. */
  host(roomId: string, bindingId?: string): HostedRoom | undefined {
    const hosted = this.rooms.get(roomId);
    return hosted && (bindingId === undefined || hosted.bindingId === bindingId) ? hosted.host : undefined;
  }

  /** The first online snapshot can follow Done. The wait starts at the binding, not at the end of the directory scan. */
  syncRemaining(roomId: string): number {
    const writer = this.rooms.get(roomId);
    return writer?.firstSync && writer.registeredOn === this.session.socket()
      ? Math.max(0, roomRequestTimeout - (performance.now() - writer.firstSync.started)) : 0;
  }

  /** The domain bound this room's host. A binding that fails retires the host. */
  bound(roomId: string, bindingId: string): void {
    const hosted = this.rooms.get(roomId), socket = this.session.socket();
    if (!hosted) return;
    hosted.bindingId = bindingId;
    hosted.firstSync = { started: performance.now() };
    const stop = (code: string) => this.stop(roomId, hosted, bindingId, socket, code);
    hosted.host.onInvalidated = () => stop("room_host_offline");
    // bind and later dispatch share this host's existing serialized storage turn.
    void hosted.host.bind(bindingId).catch(error => {
      debugError("storage", "room-bind-failed", error, { backend: "indexeddb", roomId, bindingId });
      if (this.session.socket() === socket) stop(error instanceof Error ? error.message : "room_host_failed");
    });
  }

  private stop(roomId: string, hosted: HostedWriter, bindingId: string, socket: WebSocket | null, code: string): void {
    if (this.rooms.get(roomId) !== hosted || hosted.bindingId !== bindingId) return;
    this.rooms.delete(roomId);
    if (this.session.socket() === socket) this.session.write({ type: "host_stop", roomId, bindingId });
    this.retire(hosted.host);
    this.session.report(code);
  }

  /** Runs the domain's input on the host it is bound to. A deletion that removed the room's data retires the host. */
  input(roomId: string, input: { bindingId: string; hostSessionId: string }): void {
    const hosted = this.rooms.get(roomId), socket = this.session.socket();
    if (!hosted || hosted.bindingId !== input.bindingId || this.session.view().sessionId !== input.hostSessionId) return;
    const binding = hosted.bindingId;
    const current = () => this.rooms.get(roomId) === hosted && hosted.bindingId === binding
      && this.session.socket() === socket && this.session.view().sessionId === input.hostSessionId;
    void hosted.host.dispatch(input, { current }).then(output => {
      if (!current()) return;
      const unsupported = output as Extract<ChannelCommand, { type: "host_unsupported" }>;
      if (unsupported.type === "host_unsupported") {
        this.session.write(unsupported);
        return;
      }
      const result = (output as { reply?: { result?: { type?: string; dataRemoved?: boolean } } }).reply?.result;
      if (result?.type === "deleted" && result.dataRemoved === true) {
        this.rooms.delete(roomId);
        this.retire(hosted.host);
      }
      this.session.write({ type: "host_output", roomId, output });
    }).catch(error => {
      debugError("storage", "room-dispatch-failed", error, { backend: "indexeddb", roomId, bindingId: binding });
      // Storage errors return a host output. A rejected turn leaves the domain waiting for one.
      if (current()) this.stop(roomId, hosted, binding, socket, error instanceof Error ? error.message : "room_host_failed");
    });
  }

  /** Follows an authority snapshot: a room the directory no longer lists is no longer hosted or reported here. */
  update(state: ChannelSnapshot): void {
    for (const [id, hosted] of this.rooms) {
      const room = listedRoom(state, id);
      if (room) {
        hosted.awaitingListing = false;
        if (room.available) hosted.firstSync = undefined;
        continue;
      }
      if (hosted.awaitingListing) continue;
      this.rooms.delete(id);
      this.retire(hosted.host);
    }
    for (const id of this.failed.keys()) if (!listedRoom(state, id)) this.fail(id);
  }

  /**
   * Opens and registers each stored room this user created that the directory lists, except `skipRoom`,
   * retires hosts whose room is no longer stored, and withdraws this session's bindings that no host
   * serves. `current` holds while the connection and session that asked are live.
   */
  async restore(sessionId: string, current: () => boolean, skipRoom?: string, prioritize?: readonly string[]): Promise<void> {
    this.observe();
    const complete = debugOperation("storage", "browser-hosting-restore", { sessionId });
    try {
      await this.restoreStoredRooms(sessionId, current, skipRoom, prioritize);
      if (current()) this.setRestoreFailure();
      complete(current() ? "completed" : "cancelled", { opened: this.rooms.size, unavailable: this.failed.size });
    } catch (error) {
      complete("failed", {}, error);
      if (current()) this.setRestoreFailure(error instanceof Error ? error.message : "storage_failed");
    }
  }

  /** An explicit room entry may reopen its local copy after another hosting tab leaves. */
  async reopen(roomId: string, current: () => boolean): Promise<boolean> {
    if (typeof indexedDB === "undefined") return false;
    await this.cleanup;
    if (!current()) return false;
    const { state, self } = this.session.view();
    if (!state || !self || state.channel.hostingMode !== "lightweight") return false;
    const offline = () => {
      const room = listedRoom(this.session.view().state, roomId);
      return room?.creatorId === self.id && !room.available;
    };
    if (!offline()) return false;
    const storage = await browserRoomStorage(state.channel.id, self.id);
    if (!current() || !offline()) return false;
    const writer = this.rooms.get(roomId);
    if (writer?.firstSync && writer.registeredOn === this.session.socket()) {
      if (this.syncRemaining(roomId)) return false;
      writer.firstSync = undefined;
    }
    const refused = await this.restoreRoom(roomId, storage, self.id, current, offline);
    if (refused) throw refused;
    return current() && this.rooms.get(roomId)?.registeredOn === this.session.socket();
  }

  private setRestoreFailure(failure?: string): void {
    if (failure === this.restoreFailure) return;
    this.restoreFailure = failure;
    this.session.restoreChanged();
  }

  private async restoreStoredRooms(sessionId: string, current: () => boolean, skipRoom?: string, prioritize?: readonly string[]): Promise<void> {
    await this.cleanup;
    if (!current()) return;
    const { state, self } = this.session.view();
    if (!state || !self || state.channel.hostingMode === "hosted") return;
    // A fresh visitor can only restore rooms the directory lists under their identity.
    // Retained writers also cover reservations not yet listed after a reconnect.
    if (!this.rooms.size && !this.failed.size &&
      !state.channel.rooms.some(room => room.creatorId === self.id || room.delivery?.hostSessionId === sessionId)) return;
    if (typeof indexedDB === "undefined") return;
    const storage = await browserRoomStorage(state.channel.id, self.id);
    // The scan cannot retire a writer installed while reading storage or closing another room.
    const scanned = [...this.rooms];
    const retained = new Set(await storage.storedRoomIds());
    if (!current()) return;
    for (const id of this.failed.keys()) if (!retained.has(id)) this.fail(id);
    for (const [id, hosted] of scanned) if (!retained.has(id) && this.rooms.get(id) === hosted) {
      if (!current()) return;
      this.rooms.delete(id);
      await hosted.host.close();
    }
    const preferred = [...new Set(prioritize ?? [])].filter(id => retained.has(id));
    const preferredSet = new Set(preferred);
    const ordered = [...preferred, ...[...retained].filter(id => !preferredSet.has(id))];
    let firstFailure: Error | undefined;
    for (const id of ordered) {
      if (!current()) return;
      if (id === skipRoom) continue;
      // Explicit entry can finish while Welcome is still scanning storage or recovering another room.
      if (this.rooms.get(id)?.registeredOn === this.session.socket()) continue;
      const listed = listedRoom(this.session.view().state, id);
      // Only a writer retained across this session's reconnect can own an unlisted reservation.
      if (listed ? listed.creatorId !== self.id : !this.rooms.get(id)?.awaitingListing) continue;
      try { await this.restoreRoom(id, storage, self.id, current); }
      catch (error) {
        // A late host_bound can still reach this writer while its siblings recover.
        firstFailure ??= error instanceof Error ? error : new Error("storage_failed");
        // The writer download is shared. Do not start it again for every saved room.
        if (error instanceof Error && error.message === "room_writer_unavailable") break;
      }
    }
    if (!current()) return;
    for (const room of this.session.view().state?.channel.rooms ?? []) {
      if (room.delivery?.hostSessionId === sessionId && !this.rooms.has(room.id)) {
        this.session.write({ type: "host_stop", roomId: room.id, bindingId: room.delivery.bindingId });
      }
    }
    if (firstFailure) throw firstFailure;
  }

  /** Welcome and explicit entry can reach the same writer before it even finishes opening. */
  private async registerOnce(id: string, start: (owner: Registration) => Promise<Error | undefined>): Promise<Error | undefined> {
    const socket = this.session.socket(), writer = this.rooms.get(id);
    const pending = this.registrations.get(id);
    if (pending && pending.owner.socket === socket && pending.owner.writer === writer) return pending.result;
    const owner = { socket, writer };
    const result = start(owner);
    this.registrations.set(id, { owner, result });
    try { return await result; }
    finally { if (this.registrations.get(id)?.owner === owner) this.registrations.delete(id); }
  }

  private restoreRoom(id: string, storage: Awaited<ReturnType<typeof browserRoomStorage>>, userId: string,
    current: () => boolean, offline?: () => boolean): Promise<Error | undefined> {
    return this.registerOnce(id, owner => this.openStoredRoom(id, storage, userId, current, owner, offline));
  }

  private async openStoredRoom(id: string, storage: Awaited<ReturnType<typeof browserRoomStorage>>, userId: string,
    current: () => boolean, owner: Registration, offline?: () => boolean): Promise<Error | undefined> {
    if (!current()) return;
    let hosted = owner.writer;
    let room: RoomSummary;
    try {
      if (!hosted) {
        // Welcome already checked the inventory. Direct entry can be on a
        // different device with the same account and no local copy.
        if (offline) {
          const present = await storage.hasRoom(id);
          if (!current() || !offline() || this.rooms.has(id)) return;
          if (!present) { this.fail(id); return; }
        }
        const host = await storage.openExisting(id);
        if (!current()) { await host.close(); return; }
        // A writer installed while the store opened registers its own instance.
        if (this.rooms.has(id)) { await host.close(); return; }
        hosted = { host };
        owner.writer = hosted;
        this.rooms.set(id, hosted);
      }
      room = await hosted.host.summary();
      if (room.creatorId !== userId) throw new Error("owner_mismatch");
    } catch (error) {
      debugError("storage", "room-open-failed", error, { backend: "indexeddb", roomId: id });
      if (!current() || this.rooms.get(id) !== hosted) return;
      if (error instanceof Error && error.message === "room_writer_unavailable") throw error;
      if (hosted) {
        this.rooms.delete(id);
        await hosted.host.close();
      }
      this.fail(id, error instanceof Error && error.message === "room_not_found" ? undefined : roomOpenFailure(error));
      return;
    }
    if (!current() || this.rooms.get(id) !== hosted) return;
    this.fail(id);
    if (offline && !offline()) {
      // Another tab can claim the stored binding while this copy opens.
      if (!hosted.bindingId) {
        this.rooms.delete(id);
        this.retire(hosted.host);
      }
      return;
    }
    return this.requestRegistration(room, hosted);
  }

  /** A definitive refusal belongs to this writer. Recovery can still register its siblings. */
  private async requestRegistration(room: RoomSummary, hosted: HostedWriter): Promise<Error | undefined> {
    const socket = this.session.socket();
    try {
      await this.session.request({ type: "host_register", installation: hosted.host.installation, room, resumeBinding: hosted.bindingId });
      if (this.session.socket() === socket) hosted.registeredOn = socket;
    } catch (error) {
      debugError("storage", "room-register-failed", error, { backend: "indexeddb", roomId: room.id });
      if (!(error instanceof Error) || !["forbidden", "room_not_in_domain", "room_already_hosted", "room_creation_restricted", "room_installation_mismatch"].includes(error.message)) throw error;
      if (this.rooms.get(room.id) === hosted && this.session.socket() === socket) {
        this.rooms.delete(room.id);
        if (error.message === "room_installation_mismatch") this.fail(room.id, "installation_mismatch");
        await hosted.host.close();
      }
      return error;
    }
  }

  /** Holds a host the session just opened and registers it. `current` throws once the session that opened it is gone. */
  async register(roomId: string, host: HostedRoom, current: () => void): Promise<void> {
    this.observe();
    try { current(); } catch (error) { await host.close(); throw error; }
    const replaced = this.rooms.get(roomId);
    // A reservation first appears in the directory when registration succeeds.
    const hosted = { host, awaitingListing: !listedRoom(this.session.view().state, roomId) };
    this.rooms.set(roomId, hosted);
    if (replaced) this.retire(replaced.host);
    if (replaced?.firstSync) this.session.restoreChanged();
    this.fail(roomId);
    const refused = await this.registerOnce(roomId, () => this.registerInstalled(roomId, hosted, current));
    if (refused) throw refused;
  }

  private async registerInstalled(roomId: string, hosted: HostedWriter, current: () => void): Promise<Error | undefined> {
    const { host } = hosted;
    const socket = this.session.socket();
    let summary: RoomSummary;
    try { summary = await host.summary(); }
    catch (error) {
      if (this.rooms.get(roomId) === hosted && this.session.socket() === socket) {
        this.rooms.delete(roomId);
        this.retire(host);
      }
      throw error;
    }
    current();
    if (this.rooms.get(roomId) !== hosted) throw new Error("disconnected");
    return this.requestRegistration(summary, hosted);
  }

  /** Keeps this room's host serving until `commit` replaces its durable writer, then retires it unless it already left. */
  async replace(roomId: string, commit: () => Promise<void>): Promise<void> {
    const hosted = this.rooms.get(roomId);
    await commit();
    if (hosted && this.rooms.get(roomId) === hosted) {
      this.rooms.delete(roomId);
      if (hosted.firstSync) this.session.restoreChanged();
      if (hosted.bindingId) this.session.write({ type: "host_stop", roomId, bindingId: hosted.bindingId });
      await hosted.host.close();
    }
  }

  private boundRooms() {
    const { state, sessionId } = this.session.view();
    return state?.channel.rooms.filter(room => sessionId && room.delivery?.hostSessionId === sessionId
      && this.host(room.id, room.delivery.bindingId)) ?? [];
  }

  hasBoundRooms(): boolean { return this.boundRooms().length > 0; }

  async clearMedia(
    notify: (host: HostedRoom, replies: Awaited<ReturnType<HostedRoom["clearMedia"]>>["replies"]) => Promise<void>,
    clearCache: (id: string, historyLineage: string, throughSeq: number) => Promise<void>,
  ) {
    const rooms = this.boundRooms();
    let cacheFailures = 0;
    const outcomes = await Promise.allSettled(rooms.map(async room => {
      const binding = room.delivery!.bindingId, host = this.host(room.id, binding);
      if (!host) throw new Error("stale_room_host");
      const { replies, historyLineage, throughSeq } = await host.clearMedia(binding);
      const [, cache] = await Promise.allSettled([
        notify(host, replies), clearCache(room.id, historyLineage, throughSeq),
      ]);
      if (cache.status === "rejected") cacheFailures++;
    }));
    const clearedRooms = outcomes.filter(outcome => outcome.status === "fulfilled").length;
    return { clearedRooms, failedRooms: rooms.length - clearedRooms, cacheFailures, compactionFailures: 0 };
  }

  /** Releases this session's local writers. The channel retires its bindings on leave or expiry. */
  release(): void {
    this.releaseDebug?.();
    this.releaseDebug = undefined;
    this.setRestoreFailure();
    const hosts = [...this.rooms.values()];
    this.rooms.clear();
    this.registrations.clear();
    if (this.failed.size) {
      this.failed = new Map();
      this.session.failures(this.failed);
    }
    this.retire(...hosts.map(value => value.host));
  }

  /** The stored room's reason it could not open; an omitted failure clears it. */
  private fail(roomId: string, failure?: RoomOpenFailure): void {
    if (this.failed.get(roomId) === failure) return;
    const failed = new Map(this.failed);
    if (failure) failed.set(roomId, failure);
    else failed.delete(roomId);
    this.failed = failed;
    debugEvent("storage", "room-availability", { backend: "indexeddb", roomId, failure: failure ?? null });
    this.session.failures(failed);
  }

  private retire(...hosts: HostedRoom[]): void {
    // The chain says when closing has finished, whatever each close returned.
    this.cleanup = Promise.allSettled([this.cleanup, ...hosts.map(async host => {
      const complete = debugOperation("storage", "room-retire", { backend: "indexeddb", roomId: host.roomId });
      try { await host.close(); complete("completed"); }
      catch (error) { complete("failed", {}, error); throw error; }
    })]).then(() => {});
  }
}
