import type { RoomInteraction, RoomInteractionSession } from "../lib/room-interactions";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { canRetryRoomRequest, roomRequestTimeout, type ChannelRequests } from "./channel-requests";
import type { ChannelConversation } from "./conversation";
import { can, readableRoom, refusesReading, type ChannelRequest, HISTORY_INLINE_IMAGE_INFO, HISTORY_INLINE_IMAGES, type ChannelCommand, type ChannelMessage, type ChannelRoom, type ChannelSnapshot, type SourceReactionSnapshot } from "./protocol";
import { RoomReadMarkers } from "./read-markers";
import type { CompletedPage, HistoryRefresh, PageRead, RoomHistory } from "./room-history";
import type { RoomPictures } from "./room-pictures";
import { RoomReader } from "./room-reader";
import type { RoomStages } from "./room-stages";
import type { SourceViewing } from "./source-viewing";
import type { ChannelView } from "./types";

interface Reading {
  reader: RoomReader;
  socket: WebSocket | null;
  ready: Promise<void>;
  awaitingReply?: boolean;
  /** First sequence still needing confirmation in each older view. Even an empty map needs the newest page. */
  refresh?: Map<string, number>;
  /** The earlier-page control already reporting an error for this admission. */
  earlier?: { view: string; before: number; code: string };
  /** The request in flight, including any time spent waiting for admission. */
  history?: Promise<void>;
}

function retainedPlaces(history: RoomHistory) {
  return new Map(history.away.map(view => [view, 0]));
}

interface BrowseRetry {
  bindingId: string;
  timer?: ReturnType<typeof setTimeout>;
}

function historyCommand(roomId: string, before?: number): Extract<ChannelCommand, { type: "history" }> {
  return { type: "history", roomId, ...(before === undefined ? {} : { before }), parts: [HISTORY_INLINE_IMAGE_INFO, HISTORY_INLINE_IMAGES] };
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
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Hands the page a failure nobody waits for. The next start of the same work takes the notice away. */
  background(key: string, work: Promise<unknown>, stillWanted?: () => boolean): void;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  request: ChannelRequest;
  requests(): Pick<ChannelRequests, "binding" | "browsePending" | "cancelReads">;
  write(command: ChannelCommand): void;
  conversation(): Pick<ChannelConversation, "send">;
  feedback(roomId: string, event: RoomInteraction): void;
  /** A page the room's reader read merges into the room's history. */
  applyPage(roomId: string, history: RoomHistory, page: CompletedPage): void;
  sourceReactions(roomId: string, snapshot: SourceReactionSnapshot): void;
  pictures(roomId: string): RoomPictures;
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

  /** Admission still owes this visit its first page. A deferred retry has no current reading. */
  get initialBrowse(): string | undefined {
    const current = this.reading;
    const id = this.session.roomId();
    if (current?.refresh && current.socket === this.session.socket() && !current.reader.history.paging
      && !this.session.pending(`history:${id}`)) return id;
  }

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

  /** Follows an authority snapshot: another channel ends every reading, and the last room is forgotten once it refuses
      the person. A visit is a preference, not admission, so a room missing from the list keeps it. */
  update(rooms: readonly ChannelRoom[], sameChannel: boolean): void {
    if (!sameChannel) this.clear();
    const last = rooms.find(room => room.id === this.lastRoom);
    if (last && refusesReading(last)) this.forget(last.id);
  }

  /** Closes the readers of the rooms whose writer binding the snapshot replaces, and returns those rooms. */
  rebind(state: ChannelSnapshot, previousRooms: ReadonlyMap<string, ChannelRoom> | undefined): Set<string> {
    const freshBindings = new Set(state.channel.rooms.filter(room => room.delivery
      && (previousRooms ? previousRooms.get(room.id)?.delivery?.bindingId : this.readers.get(room.id)?.bindingId)
        !== room.delivery.bindingId).map(room => room.id));
    for (const id of freshBindings) this.readers.get(id)?.close(new Error("room_unavailable"));
    return freshBindings;
  }

  /** Keep the reader's place until a new writer confirms whether it has the same history. */
  replaced(rooms: ReadonlyMap<string, ChannelRoom>): Set<string> {
    const replaced = new Set<string>();
    for (const [id, reader] of this.readers) {
      const { copy, history } = reader, room = rooms.get(id), bindingId = room?.delivery?.bindingId;
      if (!room || !bindingId || (copy ?? reader).bindingId === bindingId) continue;
      if (copy && (!room.available || room.unanswered || !room.historyLineage)) continue;
      if (copy && copy.lineage === room.historyLineage && copy.creator === room.creatorId
        && !history.loaded.some(message => message.seq > room.lastMessageSeq)) {
        reader.copy = { ...copy, bindingId };
      } else {
        replaced.add(id);
      }
    }
    return replaced;
  }

  /** Drops the readers of the rooms drop picks, with their reading and history, and returns those rooms. */
  dropReaders(drop: (id: string) => boolean): string[] {
    const dropped = [...this.readers.keys()].filter(drop);
    for (const id of dropped) {
      this.readings.get(id)?.reader.close();
      this.readings.delete(id);
      this.readers.delete(id);
    }
    return dropped;
  }

  /** The room's reader for this binding, which replaces a reader of an earlier binding and goes on from its history. */
  reader(id: string, bindingId: string): RoomReader {
    const existing = this.readers.get(id);
    if (existing?.bindingId === bindingId) return existing;
    const reader = new RoomReader(id, bindingId, {
      requestPage: async (before, signal, begin, receive) => {
        const current = this.readings.get(id);
        try {
          await this.session.request(historyCommand(id, before), { signal, bindingId,
            begin: () => {
              const room = this.session.view().state?.channel.rooms.find(room => room.id === id);
              if (room?.historyLineage) reader.copy = { lineage: room.historyLineage, creator: room.creatorId, bindingId };
              begin(room?.lastMessageSeq);
            },
            receive: record => { if (record.type === "history_page") receive(record); } });
        } catch (error) {
          // Only an unfinished admission can still replace this reader's page after the request fails.
          if (signal.aborted || error instanceof DOMException && error.name === "AbortError"
            || !current?.refresh || current !== this.reading || current.reader !== reader) throw error;
          const { state, connection } = this.session.view();
          if (current.socket !== this.session.socket() || connection !== "connected" ||
            !state || this.session.requests().binding(id) !== bindingId) throw error;
          const view = reader.history.keepEarlier(state.channel.historyWindow);
          if (view !== undefined) {
            current.refresh.set(view, 0);
            if (before !== undefined && error instanceof Error) current.earlier = { view, before, code: error.message };
            this.session.patch(this.session.historyView([id]));
          }
          throw error;
        }
      },
      applyPage: (history, page) => this.session.applyPage(id, history, page),
      send: (command, requestId) => this.session.conversation().send(command, requestId, bindingId),
      nextReactionNonce: () => ++this.reactionNonce,
      interactionChanged: () => this.publishInteractions(),
      feedback: event => this.session.feedback(id, event),
      userName: userId => this.session.view().state?.users.find(user => user.id === userId)?.name ?? this.session.view().profiles.get(userId)?.name,
      sourceReactions: snapshot => this.session.sourceReactions(id, snapshot),
      pictures: () => this.session.pictures(id),
    }, existing);
    this.readers.set(id, reader);
    return reader;
  }

  /** One page of history up to this message with the bytes of its pictures. It joins nothing loaded: the room's pictures take
      from it what the loaded messages name, and these stop naming what their writer no longer has. */
  async readPictures(roomId: string, seq: number, signal: AbortSignal): Promise<ChannelMessage[]> {
    const bindingId = this.session.requests().binding(roomId);
    if (!bindingId) throw new Error("room_unavailable");
    const reader = this.readers.get(roomId);
    const requestedId = reader?.history.find(seq)?.id;
    if (!reader || reader.bindingId !== bindingId || !requestedId) throw new Error("room_unavailable");
    let rows: ChannelMessage[] | undefined;
    await this.session.request({ type: "history", roomId, before: seq + 1, parts: [HISTORY_INLINE_IMAGES] }, { signal, bindingId, receive: record => {
      if (record.type !== "history_page") return;
      // A deleted target can leave only older rows. If present, its ID and sequence must agree.
      if (record.before !== seq + 1 || !record.parts?.includes(HISTORY_INLINE_IMAGES)
        || (record.hasMore && !record.messages.length)
        || record.messages.some(row => row.seq > seq || (row.seq === seq) !== (row.id === requestedId)
          || Object.values(row.inlineImages ?? {}).some(image => !image.data))) throw new Error("incomplete_history");
      rows = record.messages;
    } });
    if (!rows) throw new Error("incomplete_history");
    if (signal.aborted || this.readers.get(roomId) !== reader || this.session.requests().binding(roomId) !== bindingId
      || reader.history.find(seq)?.id !== requestedId) return [];
    if (reader.history.keepPictures(seq, rows)) this.session.patch(this.session.historyView([roomId]));
    return rows;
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
      const room = readableRoom(this.session.view().state?.channel.rooms, id);
      if (!room?.available || !room.delivery) continue;
      let reading = this.readings.get(id);
      if (!reading || reading.socket !== this.session.socket()) {
        const bindingId = room.delivery.bindingId;
        const reader = this.reader(id, bindingId);
        reading = { reader, socket: this.session.socket(), refresh: retainedPlaces(reader.history),
          ready: this.session.request({ type: "browse", roomId: id, active: true }) };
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
        if (current.refresh && !this.session.pending(`history:${id}`))
          this.session.background(`history:${id}`, this.loadPage(id, { replace: false }));
      }, error => {
        if (this.readings.get(id) === current && this.session.socket() === current.socket && this.session.view().connection === "connected") {
          current.reader.close(); this.readings.delete(id);
          const retrying = this.defer(id, current.reader.bindingId, error, id === retryId ? retryDelay : roomRequestTimeout);
          this.retire();
          const paging = current.reader.history.paging;
          if (this.browseRetries.has(id) && paging && !paging.refreshFailed) {
            current.reader.history.unconfirmed();
            this.session.patch(this.session.historyView([id]));
          } else if (retrying && this.session.roomId() === id) this.session.patch({});
          // A read that is tried again on its own is still on its way, not a failure to report.
          if (!retrying) this.session.background(`history:${id}`, Promise.reject(error));
        }
      });
    }
    if (!this.reading) this.retire();
    if (!!this.initialBrowse !== this.session.view().pending.has(`browse:${this.session.roomId()}`)) this.session.patch({});
  }

  /** A read of the latest page can serve admission. A jump can replace only the place it actually reached. */
  loadPage(id: string, page: PageRead, options: { signal?: AbortSignal; bindingId?: string } = {}): Promise<void> {
    const current = this.readings.get(id);
    const key = `history:${id}`;
    const pending = this.session.pending(key);
    const loading = this.session.action(key, async () => {
      if (this.session.view().connection !== "connected") throw new Error("disconnected");
      const binding = options.bindingId ?? this.session.requests().binding(id);
      if (!binding) throw new Error("room_unavailable");
      const reader = this.reader(id, binding);
      if (current?.reader === reader && page.before === undefined && (current.refresh || reader.history.paging?.refreshFailed)) {
        return this.confirmHistory(id, current, current.refresh ?? retainedPlaces(reader.history), page.view === undefined);
      }
      const tail = await reader.readPage(page, options.signal);
      if (tail && page.view !== undefined) {
        if (!current || current !== this.reading || current.reader !== reader || !reader.history.away.includes(page.view))
          throw new DOMException("Read cancelled", "AbortError");
        if (!await this.confirmRange(id, current, page.view, tail)) throw new DOMException("Read cancelled", "AbortError");
        current.refresh?.delete(page.view);
        return;
      }
      if (current?.refresh && page.view !== undefined && page.before !== undefined) {
        const last = reader.history.away.includes(page.view) ? reader.history.messagesIn(page.view)?.at(-1)?.seq : undefined;
        if (!page.replace && last !== undefined && last >= page.before) current.refresh.set(page.view, page.before);
        else if (!page.replace || last === page.before - 1) current.refresh.delete(page.view);
      }
    });
    if (current && !pending) {
      current.history = loading;
      const settled = () => {
        if (this.readings.get(id) !== current || current.history !== loading) return;
        delete current.history;
        if (current.refresh && this.session.roomId() === id && this.session.socket() === current.socket) this.browseRooms();
      };
      void loading.then(settled, settled);
    }
    return loading;
  }

  /** One range can take several pages. Leaving the room ends this pass. */
  private async confirmRange(id: string, current: Reading, view: string | undefined, refresh?: HistoryRefresh): Promise<boolean> {
    let before = refresh && !refresh.latest ? refresh.through + 1 : undefined;
    do {
      await current.reader.readPage({ before, replace: before !== undefined, refresh, view });
      before = refresh?.before;
      if (before !== undefined && view !== undefined && !current.reader.history.away.includes(view))
        throw new DOMException("Read cancelled", "AbortError");
    } while (before !== undefined && this.session.roomId() === id && this.readings.get(id) === current);
    return before === undefined;
  }

  /** Reads what is loaded of a room again from its writer: the newest messages first, then the older place of each view that has one. */
  private async confirmHistory(id: string, current: Reading, places: ReadonlyMap<string, number>, background: boolean): Promise<void> {
    const { reader } = current, { history } = reader;
    const through = this.session.view().state?.channel.rooms.find(room => room.id === id)?.lastMessageSeq ?? 0;
    const earlier = background && current.refresh ? current.earlier : undefined;
    delete current.earlier;
    delete current.refresh;
    let failedPlace: unknown;
    const confirmed: { from: number; through: number }[] = [];
    for (const view of [undefined, ...places.keys()]) {
      const left = () => view !== undefined && !history.away.includes(view);
      if (left()) continue;
      const rows = history.messagesIn(view), latest = view === undefined;
      const start = view === undefined ? 0 : places.get(view)!;
      // A completed range has already reconciled every copy, including rows clipped from the newest window.
      if (!latest && rows?.length && rows.every(row => row.seq < start || confirmed.some(range =>
        row.seq >= range.from && row.seq <= range.through))) continue;
      const refresh: HistoryRefresh | undefined = rows?.length ? { from: rows[0].seq,
        through: latest ? Math.max(through, rows.at(-1)!.seq) : rows.at(-1)!.seq, latest,
        start, window: start ? rows.filter(row => row.seq < start) : [] } : undefined;
      try {
        if (!await this.confirmRange(id, current, view, refresh)) {
          current.refresh = retainedPlaces(history);
          return;
        }
      } catch (error) {
        if (this.readings.get(id) !== current || this.session.socket() !== current.socket)
          throw new DOMException("Read cancelled", "AbortError");
        const aborted = error instanceof DOMException && error.name === "AbortError";
        if (aborted && left()) continue;
        if (aborted) current.refresh = retainedPlaces(history);
        // A failed older range need not leave another view with stale rows. Report the first failure after the pass.
        if (!latest && !aborted && this.session.roomId() === id) {
          const place = history.paging?.places?.get(view);
          history.unconfirmedPlace(view, start);
          if (earlier?.view === view && place?.history.hasMore && place.history.before === earlier.before
            && error instanceof Error && error.message === earlier.code) continue;
          failedPlace ??= error;
          continue;
        }
        if (latest && !aborted) {
          history.unconfirmed();
          for (const [key, from] of places) history.unconfirmedPlace(key, from);
          this.session.patch(this.session.historyView([id]));
        }
        throw error;
      }
      if (refresh && refresh.confirmedFrom !== undefined) confirmed.push({ from: refresh.confirmedFrom, through: refresh.through });
    }
    if (failedPlace) throw failedPlace;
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
    this.cancelRetries();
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
