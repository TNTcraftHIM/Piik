import type { RoomInteraction, RoomInteractionSession } from "../lib/room-interactions";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { canRetryRoomRequest, roomRequestTimeout, type ChannelRequests } from "./channel-requests";
import type { ChannelConversation } from "./conversation";
import { can, HISTORY_INLINE_IMAGES, type ChannelCommand, type ChannelReply, type ChannelSnapshot, type SourceReactionSnapshot } from "./protocol";
import { RoomReadMarkers } from "./read-markers";
import type { CompletedPage, HistoryRefresh, RoomHistory } from "./room-history";
import { RoomReader } from "./room-reader";
import type { RoomStages } from "./room-stages";
import type { SourceViewing } from "./source-viewing";
import type { ChannelView } from "./types";

interface Reading {
  reader: RoomReader;
  socket: WebSocket | null;
  ready: Promise<void>;
  awaitingReply?: boolean;
  history?: Promise<void>;
}

interface BrowseRetry {
  bindingId: string;
  timer?: ReturnType<typeof setTimeout>;
}

function fullHistoryCommand(roomId: string, before?: number): Extract<ChannelCommand, { type: "history" }> {
  return { type: "history", roomId, ...(before === undefined ? {} : { before }), parts: [HISTORY_INLINE_IMAGES] };
}

/** What room reading uses from the session, which keeps the connection, the requests, the identity, the selected room, the stages, viewing, voice, the conversation engine, feedback, the history and the view. */
export interface RoomReadingPort {
  view(): ChannelView;
  /** The connection now carrying the session: a reading belongs to the connection that browsed it. */
  socket(): WebSocket | null;
  /** The room the person selected. */
  roomId(): string;
  /** The identity whose last room this page remembers. */
  historyOwner(): string | undefined;
  stages(): Pick<RoomStages, "values" | "players">;
  viewing(): Pick<SourceViewing, "retrying" | "waitingRooms">;
  voiceJoined(roomId: string): boolean;
  action<T>(key: string, work: () => Promise<T>, reportError: boolean, options: { clearError: boolean }): Promise<T>;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  request(command: ChannelCommand, result?: (event: ChannelReply) => void, roomId?: string,
    options?: { signal: AbortSignal; bindingId: string; begin(): void }): Promise<void>;
  requests(): Pick<ChannelRequests, "binding" | "browsePending" | "cancelReads">;
  write(command: ChannelCommand): void;
  conversation(): Pick<ChannelConversation, "send">;
  feedback(roomId: string, event: RoomInteraction): void;
  /** A page the room's reader read merges into the room's history. */
  applyPage(roomId: string, history: RoomHistory, page: CompletedPage): void;
  sourceReactions(roomId: string, snapshot: SourceReactionSnapshot): void;
  /** The view's history of these rooms. */
  historyView(roomIds: readonly string[]): Partial<Pick<ChannelView, "messagesByRoom" | "historyByRoom" | "historyChangesByRoom">>;
  patch(patch: Partial<Pick<ChannelView, "readByRoom" | "interactionsByRoom" | "error" | "messagesByRoom" | "historyByRoom" | "historyChangesByRoom">>): void;
}

/**
 * The rooms this page reads: the browse that admits each one on a connection, the reader that holds each room
 * binding's history, the retry of a browse whose reply was lost, the read markers and the room each identity visited
 * last. A reading ends when the page no longer wants its room or the room's binding changes; a lost connection keeps
 * the readers for the next one, and another channel or identity and the session's release end every reading.
 */
export class RoomReading {
  private readonly readMarkers = new RoomReadMarkers();
  private lastRoom?: string;
  private readers = new Map<string, RoomReader>();
  private readings = new Map<string, Reading>();
  private browseRetries = new Map<string, BrowseRetry>();
  private get reading(): Reading | undefined { return this.readings.get(this.session.roomId()); }
  private readingRooms = new Set<string>();
  private reactionNonce = 0;

  constructor(private readonly session: RoomReadingPort) {}

  /** The room's reading on its current connection. */
  get(roomId: string): Reading | undefined { return this.readings.get(roomId); }

  /** The room's history, as its reader holds it. */
  history(roomId: string): RoomHistory | undefined { return this.readers.get(roomId)?.history; }

  /** The history of every room this page has a reader for. */
  *histories(): Generator<RoomHistory> {
    for (const reader of this.readers.values()) yield reader.history;
  }

  /** The domain now counts this page as reading the room. */
  browsing(roomId: string): void { this.readingRooms.add(roomId); }

  /** Whether a reader of this binding waits for the reply to this interaction request. */
  awaitsInteraction(requestId: string, bindingId: string): boolean {
    return [...this.readings.values()].some(({ reader }) => reader.bindingId === bindingId && reader.hasPendingInteraction(requestId));
  }

  /** A failed request the session no longer waits for may still carry a reader's interaction. */
  undelivered(requestId: string, roomId: string | undefined): void {
    if (roomId !== undefined) this.readings.get(roomId)?.reader.undelivered(requestId);
    else for (const { reader } of this.readings.values()) {
      if (!reader.hasPendingInteraction(requestId)) continue;
      reader.undelivered(requestId);
      break;
    }
  }

  /** Forgets the room as the identity's last one. */
  forget(id: string) {
    const owner = this.session.historyOwner();
    if (!owner) return;
    if (this.lastRoom === id) this.lastRoom = undefined;
    const lastRoomByIdentity = readRoomPreferences("lastRoomByIdentity");
    if (lastRoomByIdentity[owner] !== id) return;
    delete lastRoomByIdentity[owner];
    saveRoomPreferences({ lastRoomByIdentity });
  }

  /** The identity's last room, which its hosting restores first. */
  restoreLastRoom(identityKey: string): void {
    this.lastRoom = readRoomPreferences("lastRoomByIdentity")[identityKey];
  }

  /** Another identity was admitted: every reading ends and every reader goes. Returns the rooms whose history went. */
  identityChanged(): string[] {
    this.clear();
    const removed = [...this.readers.keys()];
    this.readers.clear();
    return removed;
  }

  /** The read markers of the snapshot's rooms for this user. */
  projectMarkers(state: ChannelSnapshot, userId: string | undefined) {
    return this.readMarkers.project(state.channel.id, userId, state.channel.rooms);
  }

  /** Follows an authority snapshot: another channel ends every reading, and a live loss of read access forgets the last room. */
  update(previousRooms: ChannelSnapshot["channel"]["rooms"] | undefined, sameChannel: boolean, restoring: boolean,
    canRead: (id: string) => boolean): void {
    if (!sameChannel) this.clear();
    const last = this.lastRoom;
    // Welcome can precede the host's private-room projection. A visit is a
    // preference, not admission. Forget it on a live loss of read access or explicit leave.
    if (!restoring && sameChannel && last && !canRead(last) && can(previousRooms?.find(room => room.id === last), "read"))
      this.forget(last);
  }

  /** Closes the readers of the rooms whose writer binding the snapshot replaces, and returns those rooms. */
  rebind(state: ChannelSnapshot, previousRooms: ChannelSnapshot["channel"]["rooms"] | undefined): Set<string> {
    const freshBindings = new Set(state.channel.rooms.filter(room => room.delivery
      && (previousRooms ? previousRooms.find(previous => previous.id === room.id)?.delivery?.bindingId : this.readers.get(room.id)?.bindingId)
        !== room.delivery.bindingId).map(room => room.id));
    for (const id of freshBindings) this.readers.get(id)?.close(new Error("room_unavailable"));
    return freshBindings;
  }

  /** Drops the readers of the rooms drop picks, with their history, and returns those rooms. */
  dropReaders(drop: (id: string) => boolean): string[] {
    const dropped = [...this.readers.keys()].filter(drop);
    for (const id of dropped) this.readers.delete(id);
    return dropped;
  }

  /** The room's reader for this binding, which replaces a reader of an earlier binding. */
  reader(id: string, bindingId: string): RoomReader {
    const existing = this.readers.get(id);
    if (existing?.bindingId === bindingId) return existing;
    const reader = new RoomReader(id, bindingId, {
      requestPage: (before, signal, begin, receive) => this.session.request(fullHistoryCommand(id, before), record => {
        if (record.type === "history_page") receive(record);
      }, id, {
        signal, bindingId,
        begin: () => begin(this.session.view().state?.channel.rooms.find(room => room.id === id)?.lastMessageSeq),
      }),
      applyPage: (history, page) => this.session.applyPage(id, history, page),
      send: (command, requestId) => this.session.conversation().send(command, requestId, bindingId),
      nextReactionNonce: () => ++this.reactionNonce,
      interactionChanged: () => this.publishInteractions(),
      feedback: event => this.session.feedback(id, event),
      userName: userId => this.session.view().state?.users.find(user => user.id === userId)?.name ?? this.session.view().profiles.get(userId)?.name,
      sourceReactions: snapshot => this.session.sourceReactions(id, snapshot),
    });
    this.readers.set(id, reader);
    return reader;
  }

  /** The person selected this room: readings it no longer wants close and the selected room is read. */
  browse(roomId: string): void {
    this.cancelRetry(roomId);
    const wanted = this.wanted();
    for (const [id, { reader }] of this.readings) if (!wanted.has(id)) reader.close();
    this.browseRooms();
  }

  /** The rooms whose hosting this page restores first: those it reads, shares in and talks in, and its last room. */
  prioritizedHostRooms(): string[] {
    const rooms = new Set<string>(this.wanted());
    for (const stage of this.session.stages().values()) if (!stage.empty) rooms.add(stage.roomId);
    for (const room of this.session.view().state?.channel.rooms ?? []) if (this.session.voiceJoined(room.id)) rooms.add(room.id);
    if (this.lastRoom) rooms.add(this.lastRoom);
    return [...rooms];
  }

  /** The rooms this page reads: the selected one and those it shares, watches, talks or waits to follow in. */
  wanted(): Set<string> {
    const state = this.session.view().state;
    const rooms = new Set(this.session.roomId() ? [this.session.roomId()] : []);
    for (const publication of state?.publications ?? []) {
      if (publication.kind !== "screen") continue;
      if (this.session.view().ownedScreens.has(publication.id) || state?.subscriptions.includes(publication.id)
        || this.session.viewing().retrying(publication.id)) {
        rooms.add(publication.roomId);
      }
    }
    for (const member of state?.voice ?? []) {
      if (member.sessionId === this.session.view().sessionId) rooms.add(member.roomId);
    }
    for (const roomId of this.session.viewing().waitingRooms()) rooms.add(roomId);
    for (const [, player] of this.session.stages().players()) rooms.add(player.roomId);
    return rooms;
  }

  /** Stops reading a room this page browsed only to open it, unless the page now wants it. */
  stopUnwanted(roomId: string): void {
    if (this.readingRooms.has(roomId) && !this.wanted().has(roomId)) this.stop(roomId);
  }

  /** A person's read of the room's history ends the wait of its deferred browse, which is tried at once. */
  retryNow(roomId: string): void {
    if (this.browseRetries.has(roomId)) {
      this.cancelRetry(roomId);
      this.browseRooms();
    }
  }

  private cancelRetry(id: string): void {
    const retry = this.browseRetries.get(id);
    if (!retry) return;
    clearTimeout(retry.timer);
    this.browseRetries.delete(id);
  }

  /** The lost connection ends the waits of deferred browses. */
  cancelRetries(): void {
    for (const id of this.browseRetries.keys()) this.cancelRetry(id);
  }

  /** Keeps the intent to read a room whose read failed, and says whether that read is tried again on its own. */
  private defer(id: string, bindingId: string, error: unknown, floor: number): boolean {
    if (!this.wanted().has(id) || this.session.requests().binding(id) !== bindingId) return false;
    // A lost reply does not withdraw the user's reading intent. Keep it
    // until they leave, and do not retry on unrelated channel updates.
    const retry: BrowseRetry = { bindingId };
    this.browseRetries.set(id, retry);
    if (!canRetryRoomRequest(error)) return false;
    retry.timer = setTimeout(() => {
      if (this.browseRetries.get(id) !== retry) return;
      this.browseRetries.delete(id);
      this.browseRooms(id, Math.min(floor * 2, 4 * roomRequestTimeout));
    }, floor * (1 + Math.random()));
    return true;
  }

  browseRooms(retryId?: string, retryDelay = roomRequestTimeout): void {
    if (this.session.view().connection !== "connected") return;
    const wanted = this.wanted();
    for (const [id, retry] of this.browseRetries) {
      if (!wanted.has(id) || this.session.requests().binding(id) !== retry.bindingId) this.cancelRetry(id);
    }
    for (const [id, reading] of this.readings) {
      const room = this.session.view().state?.channel.rooms.find(room => room.id === id);
      if (!room || !can(room, "read") || !room.available || room.delivery?.bindingId !== reading.reader.bindingId || reading.socket !== this.session.socket() && !wanted.has(id)) {
        reading.reader.close(); this.readings.delete(id);
      }
    }
    for (const id of wanted) {
      if (this.browseRetries.has(id)) continue;
      const room = this.session.view().state?.channel.rooms.find(room => room.id === id && can(room, "read") && room.available);
      if (!room?.delivery) continue;
      let reading = this.readings.get(id);
      if (!reading || reading.socket !== this.session.socket()) {
        const bindingId = room.delivery.bindingId;
        const reader = this.reader(id, bindingId);
        reading = { reader, socket: this.session.socket(), ready: this.session.request({ type: "browse", roomId: id, active: true }) };
        this.readings.set(id, reading);
      }
      const current = reading;
      // One completion for an in-flight request, even during a burst of State events.
      if (current.awaitingReply) continue;
      current.awaitingReply = true;
      void current.ready.then(() => {
        current.awaitingReply = false;
        if (this.readings.get(id) !== current || this.session.socket() !== current.socket || !this.wanted().has(id)) return;
        this.retire();
        if (this.session.view().self && this.session.requests().binding(id) === current.reader.bindingId) current.reader.admit(this.session.view().self!.id);
        if (this.session.roomId() !== id) return;
        const owner = this.session.historyOwner();
        if (owner && this.lastRoom !== id && this.session.requests().binding(id) === current.reader.bindingId) {
          this.lastRoom = id;
          const lastRoomByIdentity = readRoomPreferences("lastRoomByIdentity");
          if (lastRoomByIdentity[owner] !== id)
            saveRoomPreferences({ lastRoomByIdentity: { ...lastRoomByIdentity, [owner]: id } });
        }
        if (current.history || this.session.pending(`history:${id}`)) return;
        const history = this.readers.get(id)?.history, rows = history?.messages;
        const latest = history?.paging?.atLatest !== false;
        const refresh: HistoryRefresh | undefined = rows?.length ? { from: rows[0].seq,
          through: latest ? Math.max(room.lastMessageSeq, rows.at(-1)!.seq) : rows.at(-1)!.seq, latest, window: [] } : undefined;
        let before = !latest && refresh ? refresh.through + 1 : undefined;
        const loading = current.history = this.session.action(`history:${id}`, async () => {
          try {
            do {
              await current.reader.readPage({ before, replace: before !== undefined, refresh });
              before = refresh?.before;
            } while (before !== undefined && this.session.roomId() === id && this.readings.get(id) === current);
            // An overlay can keep a reader alive after selection leaves this room.
            if (before !== undefined) delete current.history;
          } catch (error) {
            if (this.readings.get(id) === current && this.session.socket() === current.socket) throw error;
          }
        }, true, { clearError: false });
        void loading.catch(error => {
          // Returning before the replacement browse is admitted reuses this reading.
          if (!(error instanceof DOMException && error.name === "AbortError")
            || this.readings.get(id) !== current || current.history !== loading) return;
          delete current.history;
          if (this.session.roomId() === id) this.browseRooms();
        });
      }, error => {
        if (this.readings.get(id) === current && this.session.socket() === current.socket && this.session.view().connection === "connected") {
          current.reader.close(); this.readings.delete(id);
          const retrying = this.defer(id, current.reader.bindingId, error, id === retryId ? retryDelay : roomRequestTimeout);
          this.retire();
          // A read that is tried again on its own is still on its way, not a failure to report.
          if (!retrying) this.session.patch({ error: error instanceof Error ? error.message : "operation_failed" });
        }
      });
    }
    if (!this.reading) this.retire();
  }

  private retire(): void {
    const keep = this.wanted();
    for (const [id, { reader }] of this.readings) if (!keep.has(id)) {
      reader.close(); this.readings.delete(id);
      this.session.requests().cancelReads(id);
      this.readers.get(id)?.history.resetWindow();
      this.session.patch(this.session.historyView([id]));
    }
    for (const id of this.readingRooms) {
      if (keep.has(id) && (this.readings.has(id) || this.browseRetries.get(id)?.timer !== undefined)) continue;
      if (this.session.requests().browsePending(id)) continue;
      this.stop(id);
    }
  }

  private stop(id: string): void {
    const room = this.session.view().state?.channel.rooms.find(room => room.id === id);
    if (room && can(room, "read") && !room.available) return;
    if (can(room, "read")) this.session.write({ type: "browse", roomId: id, active: false });
    this.readingRooms.delete(id);
  }

  private clear(): void {
    for (const id of this.browseRetries.keys()) this.cancelRetry(id);
    for (const { reader } of this.readings.values()) reader.close();
    this.readings.clear();
  }

  /** The lost connection leaves every reader waiting for the next one. */
  disconnect(): void {
    for (const { reader } of this.readings.values()) reader.disconnect();
  }

  /** Ends every reading as the session releases. */
  release(): void {
    this.clear();
    this.readingRooms.clear();
  }

  private publishInteractions(): void {
    const interactionsByRoom = new Map<string, RoomInteractionSession>();
    for (const [id, { reader }] of this.readings) {
      const interaction = reader.interaction;
      if (interaction) interactionsByRoom.set(id, interaction);
    }
    this.session.patch({ interactionsByRoom });
  }

  refreshMarkers = (event?: StorageEvent): void => {
    const state = this.session.view().state;
    if (!state) return;
    const readByRoom = this.readMarkers.refresh(state.channel.rooms, event?.key);
    if (readByRoom !== this.session.view().readByRoom) this.session.patch({ readByRoom });
  };

  markRead = (roomId: string, seq: number): void => {
    const state = this.session.view().state;
    if (!state) return;
    const readByRoom = this.readMarkers.advance(state.channel.rooms, roomId, seq);
    if (readByRoom !== this.session.view().readByRoom) this.session.patch({ readByRoom });
  };
}
