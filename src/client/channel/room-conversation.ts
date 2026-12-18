import { anySignal } from "../lib/abort-signal";
import type { ChannelAttachments, DraftFile, PreparedFile } from "./attachments";
import type { ChannelRequests } from "./channel-requests";
import { historyProfileIds } from "./message-history";
import { can, viewSourceKey, type ChannelCommand, type ChannelMessage, type ChannelReply, type ChannelSnapshot, type ConversationReply, type MessageReactionSnapshot, type ReceivedRecord, type SourceReactionSnapshot, type ViewSource } from "./protocol";
import type { CompletedPage, RoomHistory } from "./room-history";
import type { RoomReading } from "./room-reading";
import { messageRemoved, type ChannelView, type ChatAttachmentPreparation, type ChatOptions, type SendingMessage } from "./types";

/** What the conversation uses from the session, which keeps the connection, the requests, the room reading, the attachments, the profiles and the view. */
export interface RoomConversationPort {
  view(): ChannelView;
  /** The connection now carrying the session: a history read belongs to the connection that browsed its room. */
  socket(): WebSocket | null;
  closed(): boolean;
  reading(): Pick<RoomReading, "get" | "reader" | "history" | "wanted" | "retryNow" | "markRead">;
  attachments(): Pick<ChannelAttachments, "describe" | "confirmed" | "removeMessages" | "clearLocalCache">;
  action<T>(key: string, work: () => Promise<T>, reportError: boolean | (() => boolean), options?: { clearError?: boolean }): Promise<T>;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  request(command: ChannelCommand, result?: (event: ChannelReply) => void, roomId?: string,
    options?: { signal?: AbortSignal; bindingId?: string }): Promise<void>;
  requests(): Pick<ChannelRequests, "binding" | "waiting" | "retire" | "reject">;
  /** A signal that aborts with the check's error once a view change makes the check throw. */
  stale(check: () => void): { signal: AbortSignal; dispose: () => void };
  loadProfiles(ids: readonly string[]): Promise<unknown>;
  patch(patch: Partial<Pick<ChannelView, "messagesByRoom" | "historyByRoom" | "historyChangesByRoom" | "sourceReactions" | "error">>): void;
  changed(): void;
}

/**
 * The rooms' conversation on this page: each record the conversation engine delivers into its room's history, the
 * sends this page makes with the attempt a retry repeats, and the history a person pages through. An attempt ends
 * when its send succeeds or the person discards it, or once the room's access or history lineage changes; another
 * identity and the session's close discard every attempt.
 */
export class RoomConversation {
  private outgoing = new Map<string, {
    bindingId: string; historyLineage?: string; content: string; files: PreparedFile[]; command: Extract<ChannelCommand, { type: "chat" }>;
  }>();
  /** Each room's unanswered send, owned by its sendChat call and published whole by every patch. */
  private sending: ChannelView["sendingByRoom"] = {};

  constructor(private readonly session: RoomConversationPort) {}

  viewSlice(): Pick<ChannelView, "sendingByRoom"> { return { sendingByRoom: this.sending }; }

  /** A record or notice the conversation engine delivered for one of this page's rooms. */
  receive(reply: ReceivedRecord): void {
    const request = reply.role === "notice" ? undefined : this.session.requests().waiting(reply.requestId);
    const addressed = request?.writerResult && request.roomId === reply.roomId && request.bindingId === reply.bindingId;
    const reader = this.session.reading().get(reply.roomId)?.reader;
    if (reply.role === "unknown_record") {
      if (addressed) {
        this.session.requests().retire(reply.requestId);
        request.reject(new Error("unknown_outcome"));
      } else if (reader?.bindingId === reply.bindingId && reader.hasPendingInteraction(reply.requestId)) {
        reader.undelivered(reply.requestId);
      }
      return;
    }
    const record = reply.role === "notice" ? reply.notice : reply.record;
    if (addressed && record.type !== request.writerResult && record.type !== "error") {
      this.session.requests().reject(reply.requestId, "invalid_response");
      return;
    }
    if (record.type === "message_deleted" || record.type === "history_cleared" || record.type === "room_media_cleared") {
      if (!this.session.view().state?.channel.rooms.some(room => room.id === reply.roomId && can(room, "read") && room.delivery?.bindingId === reply.bindingId)) return;
      if (record.type === "room_media_cleared") {
        this.session.reading().reader(reply.roomId, reply.bindingId).history.clearMedia(record.throughSeq);
        this.session.patch(this.historyView([reply.roomId]));
      } else this.applyHistoryRemoval(reply.roomId, reply.bindingId, record);
    }
    if (record.type === "message_edited") {
      if (!this.session.view().state?.channel.rooms.some(room => room.id === reply.roomId && can(room, "read") && room.delivery?.bindingId === reply.bindingId)) return;
      const history = this.session.reading().reader(reply.roomId, reply.bindingId).history;
      history.applyEdit(reply.bindingId, record);
      this.session.patch(this.historyView([reply.roomId]));
    }
    if (record.type === "reaction" && record.snapshot?.type === "message") {
      this.applyReactionSnapshot(reply.roomId, reply.bindingId, record.snapshot);
    }
    if (record.type === "interaction_ready" || record.type === "reaction" || (record.type === "error" && !request)) {
      if (reader?.bindingId === reply.bindingId && reader.receiveInteraction(reply.role === "record" ? reply.requestId : undefined, record)) return;
    }
    if (reply.role === "notice" && record.type === "live_message") {
      if (this.session.view().state?.channel.rooms.some(room => room.id === reply.roomId && room.delivery?.bindingId === reply.bindingId)) {
        this.applyMessage(reply.roomId, reply.bindingId, record.message, true);
      }
      return;
    }
    if (!addressed) return;
    if (request.seekAfter !== undefined && record.type !== "error") {
      if (record.type !== "history_seek_result" || record.after !== request.seekAfter
        || (record.seq !== null && (!Number.isSafeInteger(record.seq) || record.seq <= record.after))) {
        this.session.requests().reject(reply.requestId, "invalid_response");
        return;
      }
      request.result?.(record);
    }
    const history = this.session.reading().history(reply.roomId);
    if (record.type === "history_page") request.result?.(record);
    else if (record.type === "confirmed" && !messageRemoved(history?.changes, record.message.seq)) {
      request.result?.(record);
      const { id, seq, reactions } = record.message;
      if (reactions.revision > 0) this.applyReactionSnapshot(reply.roomId, reply.bindingId, {
        messageId: id, messageSeq: seq, ...reactions,
      });
      this.applyMessage(reply.roomId, reply.bindingId, record.message, record.inserted);
    }
    this.session.requests().retire(reply.requestId);
    if (record.type === "error") request.reject(new Error(record.code));
    else request.resolve();
  }

  private applyHistoryRemoval(roomId: string, bindingId: string, record: Extract<ConversationReply["record"], { type: "message_deleted" | "history_cleared" }>): void {
    this.applyHistoryRemovals(roomId, this.session.reading().reader(roomId, bindingId).history, record.type === "history_cleared" ? record.throughSeq : 0,
      record.type === "message_deleted" ? [record.messageSeq] : []);
  }

  private applyHistoryRemovals(roomId: string, history: RoomHistory, throughSeq: number, messageSeqs: number[]): void {
    const removed = history.remove(throughSeq, messageSeqs, this.session.view().state!.channel.historyWindow);
    this.session.patch(this.historyView([roomId]));
    this.session.attachments().removeMessages(roomId, removed);
    this.session.reading().get(roomId)?.reader.removeMessages(removed);
    if (throughSeq) this.session.reading().markRead(roomId, throughSeq);
  }

  private applyReactionSnapshot(roomId: string, bindingId: string, snapshot: MessageReactionSnapshot): void {
    const state = this.session.view().state;
    if (!state?.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.delivery?.bindingId === bindingId)) return;
    const history = this.session.reading().history(roomId), messages = history?.messages;
    if (!history) return;
    history.applyReactions(bindingId, snapshot);
    if (history.messages !== messages) this.session.patch(this.historyView([roomId]));
  }

  reactionSource(source: ViewSource, roomId?: string, state = this.session.view().state) {
    const matches = (value: { id: string; roomId: string }) => value.id === source.id && (roomId === undefined || value.roomId === roomId);
    return source.kind === "watch" ? state?.watchActivities.find(matches)
      : state?.publications.find(publication => publication.kind === "screen" && matches(publication));
  }

  applySourceReactions(roomId: string, snapshot: SourceReactionSnapshot): void {
    if (!this.reactionSource(snapshot.source, roomId)) return;
    const key = viewSourceKey(snapshot.source);
    const previous = this.session.view().sourceReactions.get(key);
    if (previous && previous.revision >= snapshot.revision) return;
    this.session.patch({ sourceReactions: new Map(this.session.view().sourceReactions).set(key, snapshot) });
  }

  /** The view's source reactions whose source the state still holds, in a room this page reads on its binding. */
  liveSourceReactions(state: ChannelSnapshot, canRead: (roomId: string) => boolean, freshBindings: ReadonlySet<string>): ChannelView["sourceReactions"] {
    return new Map([...this.session.view().sourceReactions].filter(([, { source }]) => {
      const live = this.reactionSource(source, undefined, state);
      return live && canRead(live.roomId) && !freshBindings.has(live.roomId);
    }));
  }

  applyPage(roomId: string, history: RoomHistory, page: CompletedPage): void {
    const state = this.session.view().state;
    if (!state?.channel.rooms.some(room => room.id === roomId && can(room, "read"))) return;
    // Rows missing from a refreshed range leave with their effects before the rest of the page merges.
    if (page.missing.length) this.applyHistoryRemovals(roomId, history, 0, page.missing);
    if (!history.mergePage(page, state.channel.historyWindow)) return;
    this.session.patch(this.historyView([roomId]));
    void this.session.loadProfiles(historyProfileIds(history.messages!)).catch(() => {});
  }

  private applyMessage(roomId: string, bindingId: string, message: ChannelMessage, live: boolean): void {
    const state = this.session.view().state;
    if (!state?.channel.rooms.some(room => room.id === roomId && can(room, "read"))) return;
    const history = this.session.reading().reader(roomId, bindingId).history, visible = history.visible(message);
    if (!visible) return;
    message = visible;
    void this.session.loadProfiles(historyProfileIds([message])).catch(() => {});
    if (live) this.session.reading().get(roomId)?.reader.receiveLiveMessage(message);
    if (history.receiveMessage(message, live, state.channel.historyWindow)) this.session.patch(this.historyView([roomId]));
  }

  /** The only writer of the view's history maps, which project each listed room's RoomHistory. */
  historyView(roomIds: readonly string[]): Partial<Pick<ChannelView, "messagesByRoom" | "historyByRoom" | "historyChangesByRoom">> {
    if (!roomIds.length) return {};
    const messagesByRoom = { ...this.session.view().messagesByRoom }, historyByRoom = { ...this.session.view().historyByRoom }, historyChangesByRoom = { ...this.session.view().historyChangesByRoom };
    for (const id of roomIds) {
      const history = this.session.reading().history(id);
      if (history?.messages) messagesByRoom[id] = history.messages; else delete messagesByRoom[id];
      if (history?.paging) historyByRoom[id] = history.paging; else delete historyByRoom[id];
      if (history?.changes) historyChangesByRoom[id] = history.changes; else delete historyChangesByRoom[id];
    }
    return { messagesByRoom, historyByRoom, historyChangesByRoom };
  }

  discardRetry = (roomId: string, bindingId?: string): void => {
    const attempt = this.outgoing.get(roomId);
    if (attempt && attempt.bindingId === bindingId) this.outgoing.delete(roomId);
  };
  /** Another identity was admitted or the session closed: no attempt is tried again. */
  discardRetries(): void { this.outgoing.clear(); }
  /** A room this page can no longer read, or whose history began again, keeps no attempt. */
  update(state: ChannelSnapshot, canRead: (roomId: string) => boolean): void {
    for (const [id, attempt] of this.outgoing) {
      const lineage = state.channel.rooms.find(room => room.id === id)?.historyLineage;
      if (!canRead(id) || (lineage && lineage !== attempt.historyLineage)) this.outgoing.delete(id);
    }
  }
  send = (roomId: string, text: string, files: DraftFile[] = [], signal?: AbortSignal, options: ChatOptions = {}, preparation?: ChatAttachmentPreparation): Promise<void> => this.session.action(`chat:${roomId}`, () => {
    const reading = this.session.reading().get(roomId);
    const sent = this.sendChat(roomId, text, files, signal, options, preparation);
    if (reading) void reading.reader.followAfterSend(sent,
      () => this.session.pending(`history:${roomId}`) ? reading.history : undefined,
      follow => {
        if (this.session.reading().get(roomId) === reading && this.session.reading().wanted().has(roomId) && this.session.reading().history(roomId)?.paging?.atLatest === false)
          return this.requestHistory(roomId, undefined, false, { clearError: false, signal: follow, reportError: () => !follow.aborted });
      }).catch(() => {});
    return sent;
  }, false);

  private async sendChat(roomId: string, text: string, files: DraftFile[], signal: AbortSignal | undefined, options: ChatOptions,
    preparation?: ChatAttachmentPreparation): Promise<void> {
    signal?.throwIfAborted();
    const room = this.session.view().state?.channel.rooms.find(room => room.id === roomId);
    if (files.length && !room?.capabilities.attachments) throw new Error("attachments_unavailable");
    const sessionId = this.session.view().sessionId, bindingId = this.session.requests().binding(roomId);
    if (!sessionId || this.session.view().connection !== "connected") throw new Error("disconnected");
    if (!bindingId) throw new Error("room_unavailable");
    const draft = { text, ...structuredClone(options) }, content = JSON.stringify(draft);
    const sending = { ...draft, attachments: files.map(({ id, file }) => ({ id, name: file.name, size: file.size })), submittedAt: Date.now() };
    this.sending = { ...this.sending, [roomId]: sending };
    this.session.changed();
    try {
      const previous = this.outgoing.get(roomId);
      const retry = previous && previous.historyLineage === room?.historyLineage
        && previous.content === content && previous.files.length === files.length
        && files.every((entry, index) => entry.id === previous.files[index].id && entry.file === previous.files[index].file) ? previous : undefined;
      let prepared = retry?.files ?? [];
      if (!retry && files.length) {
        const lifetime = this.session.stale(() => {
          if (this.session.closed() || this.session.view().sessionId !== sessionId) throw new Error("disconnected");
          if (this.session.requests().binding(roomId) !== bindingId) throw new Error("room_unavailable");
        });
        try {
          const signals = [preparation?.signal, signal, lifetime.signal].filter(value => value !== undefined);
          const fileSignal = signals.length === 1 ? lifetime.signal : anySignal(signals);
          prepared = await this.session.attachments().describe(files, fileSignal, preparation?.progress);
          fileSignal.throwIfAborted();
        } finally { lifetime.dispose(); }
      }
      if (this.session.closed() || this.session.view().sessionId !== sessionId) throw new Error("disconnected");
      preparation?.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (this.session.requests().binding(roomId) !== bindingId) throw new Error("room_unavailable");
      // Retry the prepared command even if its selected disk file is no longer readable.
      const attempt = { bindingId, historyLineage: room?.historyLineage, content, files: prepared, command: retry?.command ?? {
        type: "chat" as const, roomId, ...draft, nonce: crypto.randomUUID(), attachments: prepared.map(file => file.attachment),
        inlineImages: Object.fromEntries(prepared.flatMap(file => file.inlineImage ? [[file.id, file.inlineImage]] : [])),
      } };
      preparation?.progress(null);
      this.outgoing.set(roomId, attempt);
      await this.session.request(attempt.command, event => {
        if (event.type !== "confirmed") return;
        this.retireSending(roomId, sending);
        this.session.attachments().confirmed(roomId, event.message, prepared);
      }, roomId, { signal, bindingId });
      if (this.outgoing.get(roomId) === attempt) this.outgoing.delete(roomId);
    } finally { this.retireSending(roomId, sending); }
  }

  /** Does not patch: the confirmation's insert or the action's closing patch publishes the retirement with its outcome. */
  private retireSending(roomId: string, sending: SendingMessage): void {
    if (this.sending[roomId] !== sending) return;
    const { [roomId]: _retired, ...rest } = this.sending;
    this.sending = rest;
  }
  edit = (roomId: string, messageSeq: number, messageId: string, text: string, mentions: NonNullable<ChatOptions["mentions"]>): Promise<void> =>
    this.session.action(`edit-message:${roomId}:${messageId}`, () => this.session.request({ type: "edit_message", roomId, messageSeq, messageId, text, mentions }), false);
  delete = (roomId: string, messageSeq: number, messageId: string): Promise<void> =>
    this.session.action(`delete-message:${roomId}:${messageId}`, () => this.session.request({ type: "delete_message", roomId, messageSeq, messageId }), false);
  purgeHistory = (roomId: string): Promise<void> => this.session.action(`clear-history:${roomId}`, () => {
    const room = this.session.view().state?.channel.rooms.find(value => value.id === roomId && can(value, "read") && value.available);
    if (!room) throw new Error("room_unavailable");
    return this.session.request({ type: "clear_history", roomId, throughSeq: room.lastMessageSeq });
  }, false);
  clearLocalCache = (roomId: string): Promise<void> =>
    this.session.action(`clear-local-cache:${roomId}`, () => this.session.attachments().clearLocalCache(roomId), false);
  loadHistory = (roomId: string): Promise<void> => this.navigateHistory(roomId, this.session.reading().history(roomId)?.paging?.before);
  loadLatestHistory = (roomId: string): Promise<void> => this.navigateHistory(roomId);
  private async afterHistoryFollow<T>(roomId: string, read: () => Promise<T>): Promise<T> {
    const reading = this.session.reading().get(roomId);
    const retired = reading?.reader.cancelFollow();
    if (retired) {
      await retired;
      if (this.session.reading().get(roomId) !== reading || reading?.socket !== this.session.socket())
        throw new DOMException("Read cancelled", "AbortError");
    }
    return read();
  }
  private navigateHistory(roomId: string, before?: number): Promise<void> {
    this.session.reading().retryNow(roomId);
    return this.afterHistoryFollow(roomId, () => this.requestHistory(roomId, before));
  }
  loadMessage = (roomId: string, seq: number): Promise<void> =>
    this.afterHistoryFollow(roomId, async () => { await this.ensureMessage(roomId, seq); });

  private async ensureMessage(roomId: string, seq: number, options: { signal?: AbortSignal; bindingId?: string } = {}): Promise<ChannelMessage> {
    if (!this.session.reading().history(roomId)?.messages?.some(message => message.seq === seq)) {
      await this.requestHistory(roomId, seq + 1, true, options);
    }
    options.signal?.throwIfAborted();
    const message = this.session.reading().history(roomId)?.messages?.find(message => message.seq === seq);
    if (!message) throw new Error("message_unavailable");
    return message;
  }

  findUnread = async (roomId: string, after: number, signal: AbortSignal): Promise<ChannelMessage | null> => {
    signal.throwIfAborted();
    const sessionId = this.session.view().sessionId;
    const room = this.session.view().state?.channel.rooms.find(room => room.id === roomId);
    const bindingId = room?.delivery?.bindingId;
    const reading = this.session.reading().get(roomId);
    const retired = reading?.reader.cancelFollow();
    if (retired) await retired;
    const guard = () => {
      signal.throwIfAborted();
      if (this.session.view().connection !== "connected" || this.session.view().sessionId !== sessionId) throw new Error("disconnected");
      if (this.session.reading().get(roomId) !== reading || !this.session.reading().wanted().has(roomId)) throw new DOMException("Read cancelled", "AbortError");
      if (!bindingId || !this.session.view().state?.channel.rooms.some(room => room.id === roomId && can(room, "read")
        && room.available && room.delivery?.bindingId === bindingId && room.historyLineage)) throw new Error("room_unavailable");
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      guard();
      let seq!: number | null;
      await this.session.request({ type: "history_seek", roomId, after }, event => {
        if (event.type === "history_seek_result") seq = event.seq;
      }, roomId, { signal, bindingId });
      guard();
      if (seq === null) return null;
      try {
        const message = await this.ensureMessage(roomId, seq, { signal, bindingId });
        guard();
        return message;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "message_unavailable" || attempt === 1) throw error;
        after = seq;
      }
    }
    throw new Error("message_unavailable");
  };

  private requestHistory(roomId: string, before?: number, replace = false, options: { clearError?: boolean; reportError?: () => boolean; signal?: AbortSignal; bindingId?: string } = {}): Promise<void> {
    const reading = this.session.reading().get(roomId);
    const pending = this.session.pending(`history:${roomId}`);
    const loading = this.session.action(`history:${roomId}`, async () => {
      // A manual retry retires the previous page notice. The new failure belongs to its conversation caller.
      if (!options.signal) this.session.patch({ error: null });
      if (this.session.view().connection !== "connected") throw new Error("disconnected");
      const bindingId = options.bindingId ?? this.session.requests().binding(roomId);
      if (!bindingId) throw new Error("room_unavailable");
      await this.session.reading().reader(roomId, bindingId).readPage({ before, replace }, options.signal);
    }, options.reportError ?? false, options);
    if (reading && !pending) reading.history = loading;
    return loading;
  }
}
