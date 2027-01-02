import { anySignal } from "../lib/abort-signal";
import type { ChannelAttachments, PreparedFile } from "./attachments";
import type { ChannelRequests } from "./channel-requests";
import { historyProfileIds } from "./message-history";
import { readableRoom, viewSourceKey, type ChannelCommand, type ChannelMessage, type ChannelRequest, type ChannelSnapshot, type ConversationReply, type MessageReactionSnapshot, type ReceivedRecord, type SourceReactionSnapshot, type ViewSource } from "./protocol";
import type { CompletedPage, RoomHistory } from "./room-history";
import type { RoomReading } from "./room-reading";
import { listedRoom } from "./routing-snapshot";
import { messageRemoved, type ChannelView, type ChatAttachmentPreparation, type ChatOptions, type ChatSubmission, type SendingMessage } from "./types";

type ConfirmedRecord = Extract<ConversationReply["record"], { type: "confirmed" }>;

/** What the conversation uses from the session, which keeps the connection, the requests, the room reading, the attachments, the profiles and the view. */
export interface RoomConversationPort {
  view(): ChannelView;
  /** The connection now carrying the session: a history read belongs to the connection that browsed its room. */
  socket(): WebSocket | null;
  closed(): boolean;
  reading(): Pick<RoomReading, "get" | "reader" | "loadPage" | "history" | "wanted" | "retryNow" | "markRead">;
  attachments(): Pick<ChannelAttachments, "describe" | "confirmed" | "removeMessages" | "clearLocalCache" | "pictures">;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Hands the page a failure nobody waits for. The next start of the same work takes the notice away. */
  background(key: string, work: Promise<unknown>, stillWanted?: () => boolean): void;
  request: ChannelRequest;
  requests(): Pick<ChannelRequests, "binding" | "waiting" | "retire" | "reject">;
  /** A signal that aborts with the check's error once a view change makes the check throw. */
  stale(check: () => void): { signal: AbortSignal; dispose: () => void };
  loadProfiles(ids: readonly string[]): Promise<unknown>;
  patch(patch: Partial<Pick<ChannelView, "messagesByRoom" | "historyByRoom" | "historyChangesByRoom" | "sourceReactions" | "error">>): void;
  changed(): void;
}

/** A send that has not succeeded, kept so its retry repeats the same command and a late confirmation settles it. */
interface ChatAttempt {
  bindingId: string;
  historyLineage?: string;
  files: PreparedFile[];
  command: Extract<ChannelCommand, { type: "chat" }>;
  /** Retries share the writer's nonce, but each confirmation names the request it answered. */
  requests: Set<string>;
  confirmed?: ChannelMessage;
  confirmedLate?(): void;
}

/**
 * The rooms' conversation on this page: each record the conversation engine delivers into its room's history, the
 * sends this page makes with the attempt a retry repeats, and the history a person pages through. An attempt ends
 * when the writer confirms it or the person discards it, or once the room's access or history lineage changes; another
 * identity and the session's close discard every attempt.
 */
export class RoomConversation {
  /** The attempts by submission. */
  private outgoing = new Map<string, ChatAttempt>();
  /** Each room's unanswered sends, a row owned by its sendChat call and published whole by every patch. */
  private sending: ChannelView["sendingByRoom"] = {};

  constructor(private readonly session: RoomConversationPort) {}

  get hasSends(): boolean { return Object.keys(this.sending).length > 0; }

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
      if (readableRoom(this.session.view().state?.channel.rooms, reply.roomId)?.delivery?.bindingId !== reply.bindingId) return;
      if (record.type === "room_media_cleared") {
        this.session.reading().reader(reply.roomId, reply.bindingId).history.clearMedia(record.throughSeq);
        this.session.patch(this.historyView([reply.roomId]));
      } else this.applyHistoryRemoval(reply.roomId, reply.bindingId, record);
    }
    if (record.type === "message_edited") {
      if (readableRoom(this.session.view().state?.channel.rooms, reply.roomId)?.delivery?.bindingId !== reply.bindingId) return;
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
    if (!addressed) {
      if (record.type === "confirmed" && reply.role === "record") this.confirmLate(reply.requestId, reply.roomId, reply.bindingId, record);
      return;
    }
    if (request.seekAfter !== undefined && record.type !== "error") {
      if (record.type !== "history_seek_result" || record.after !== request.seekAfter
        || (record.seq !== null && (!Number.isSafeInteger(record.seq) || record.seq <= record.after))) {
        this.session.requests().reject(reply.requestId, "invalid_response");
        return;
      }
      request.receive(record);
    }
    if (record.type === "history_page") request.receive(record);
    else if (record.type === "confirmed") this.applyConfirmed(reply.roomId, reply.bindingId, record, request.receive);
    this.session.requests().retire(reply.requestId);
    if (record.type === "error") request.reject(new Error(record.code));
    else request.resolve();
  }

  private applyConfirmed(roomId: string, bindingId: string, record: ConfirmedRecord, receive: (record: ConfirmedRecord) => void): void {
    if (messageRemoved(this.session.reading().history(roomId)?.changes, record.message.seq)) return;
    receive(record);
    const { id, seq, reactions } = record.message;
    if (reactions.revision > 0) this.applyReactionSnapshot(roomId, bindingId, { messageId: id, messageSeq: seq, ...reactions });
    this.applyMessage(roomId, bindingId, record.message, record.inserted);
  }

  /** A late confirmation can settle a failed send. During a retry keep it until the retry itself settles. */
  private confirmLate(requestId: string, roomId: string, bindingId: string, record: ConfirmedRecord): void {
    if (this.session.requests().binding(roomId) !== bindingId) return;
    const [id, attempt] = [...this.outgoing].find(([, value]) => value.requests.has(requestId)) ?? [];
    if (attempt && (attempt.command.roomId !== roomId || attempt.bindingId !== bindingId
      || record.message.userId !== this.session.view().self?.id)) return;
    const sending = attempt && this.sending[roomId]?.some(row => row.id === id);
    // A removed message still settled the send. Never offer its attachment again.
    if (attempt && sending) attempt.confirmed = record.message;
    this.applyConfirmed(roomId, bindingId, record, ({ message }) => {
      if (attempt && !sending) this.session.attachments().confirmed(roomId, message, attempt.files);
    });
    if (!attempt || sending) return;
    this.outgoing.delete(id!);
    attempt.confirmedLate?.();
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
    if (readableRoom(this.session.view().state?.channel.rooms, roomId)?.delivery?.bindingId !== bindingId) return;
    if (this.session.reading().history(roomId)?.applyReactions(bindingId, snapshot)) this.session.patch(this.historyView([roomId]));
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
    if (!state || !readableRoom(state.channel.rooms, roomId)) return;
    // Rows missing from a refreshed range leave with their effects before the rest of the page merges.
    if (page.missing.length) this.applyHistoryRemovals(roomId, history, 0, page.missing);
    if (!history.mergePage(page, state.channel.historyWindow)) return;
    this.session.patch(this.historyView([roomId]));
    this.session.attachments().pictures(roomId).load();
    void this.session.loadProfiles(historyProfileIds(history.messagesIn(page.page.view)!)).catch(() => {});
  }

  private applyMessage(roomId: string, bindingId: string, message: ChannelMessage, live: boolean): void {
    const state = this.session.view().state;
    if (!state || !readableRoom(state.channel.rooms, roomId)) return;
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

  discardRetry = (submissionId: string): void => { this.outgoing.delete(submissionId); };
  /** Another identity was admitted or the session closed: no attempt is tried again. */
  discardRetries(): void { this.outgoing.clear(); this.sending = {}; }
  /** A pending row belongs to its writer. A deliberate retry can outlive that writer on the same history. */
  update(state: ChannelSnapshot, canRead: (roomId: string) => boolean): void {
    for (const roomId of Object.keys(this.sending)) {
      const before = listedRoom(this.session.view().state, roomId), room = listedRoom(state, roomId);
      if (!canRead(roomId) || !room?.available || room.delivery?.bindingId !== before?.delivery?.bindingId
        || before?.historyLineage && room.historyLineage !== before.historyLineage) this.retireSending(roomId);
    }
    for (const [id, attempt] of this.outgoing) {
      const { roomId } = attempt.command, room = listedRoom(state, roomId);
      // A public directory entry may name the writer before it names the history.
      // Only that writer can establish which history owns an unanswered send.
      const replaced = attempt.historyLineage
        ? room?.historyLineage && room.historyLineage !== attempt.historyLineage
        : room?.delivery?.bindingId !== attempt.bindingId;
      if (!canRead(roomId) || replaced) this.outgoing.delete(id);
      else attempt.historyLineage ??= room?.historyLineage;
    }
  }
  send = (roomId: string, submission: ChatSubmission, signal?: AbortSignal, preparation?: ChatAttachmentPreparation): Promise<void> => this.session.action(`chat:${roomId}:${submission.id}`, () => {
    if (this.session.view().pending.has("chat")) throw new Error("operation_pending");
    const reading = this.session.reading().get(roomId);
    const sent = this.sendChat(roomId, submission, signal, preparation);
    const view = submission.view;
    if (reading && view !== undefined) void reading.reader.followAfterSend(view, sent,
      () => reading.history, () => this.returnToLatest(roomId, view)).catch(() => {});
    return sent;
  });

  private async sendChat(roomId: string, { id, files = [], view: _view, confirmedLate, ...message }: ChatSubmission, signal?: AbortSignal,
    preparation?: ChatAttachmentPreparation): Promise<void> {
    signal?.throwIfAborted();
    const room = listedRoom(this.session.view().state, roomId);
    if (files.length && !room?.capabilities.attachments) throw new Error("attachments_unavailable");
    const sessionId = this.session.view().sessionId, bindingId = this.session.requests().binding(roomId);
    if (!sessionId || this.session.view().connection !== "connected") throw new Error("disconnected");
    if (!bindingId) throw new Error("room_unavailable");
    const checkDestination = (expectedLineage = room?.historyLineage) => {
      if (this.session.closed() || this.session.view().sessionId !== sessionId) throw new Error("disconnected");
      const lineage = listedRoom(this.session.view().state, roomId)?.historyLineage;
      if (this.session.requests().binding(roomId) !== bindingId || lineage !== expectedLineage) throw new Error("room_unavailable");
    };
    const draft = structuredClone(message);
    const previous = this.outgoing.get(id);
    const retry = previous?.command.roomId === roomId && previous.historyLineage === room?.historyLineage ? previous : undefined;
    // The sending row draws the pictures the message carries as soon as they exist: a retry's at once, a new send's once prepared.
    const pictures = (inlineImages: ChannelMessage["inlineImages"]) => inlineImages && Object.keys(inlineImages).length ? { inlineImages } : undefined;
    const sending: SendingMessage = { ...draft, id, attachments: files.map(({ id, file }) => ({ id, name: file.name, size: file.size })),
      ...pictures(retry?.command.inlineImages), preparing: !retry && files.length > 0, submittedAt: Date.now() };
    this.showSending(roomId, sending);
    try {
      let prepared = retry?.files ?? [];
      if (!retry && files.length) {
        const lifetime = this.session.stale(checkDestination);
        try {
          const signals = [preparation?.signal, signal, lifetime.signal].filter(value => value !== undefined);
          const fileSignal = signals.length === 1 ? lifetime.signal : anySignal(signals);
          prepared = await this.session.attachments().describe(files, fileSignal, preparation?.progress);
          fileSignal.throwIfAborted();
        } finally { lifetime.dispose(); }
      }
      checkDestination();
      preparation?.signal.throwIfAborted();
      signal?.throwIfAborted();
      // Retry the prepared command even if its selected disk file is no longer readable.
      const attempt: ChatAttempt = { requests: retry?.bindingId === bindingId ? retry.requests : new Set(),
        bindingId, historyLineage: room?.historyLineage, files: prepared, confirmedLate, command: retry?.command ?? {
        type: "chat" as const, roomId, ...draft, nonce: crypto.randomUUID(), attachments: prepared.map(file => file.attachment),
        inlineImages: Object.fromEntries(prepared.flatMap(file => file.inlineImage ? [[file.id, file.inlineImage]] : [])),
      } };
      if (sending.preparing) this.showSending(roomId, { ...sending, ...pictures(attempt.command.inlineImages), preparing: false });
      preparation?.progress(null);
      this.outgoing.set(id, attempt);
      await this.session.request(attempt.command, { signal, bindingId, begin: requestId => { attempt.requests.add(requestId); }, receive: record => {
        if (record.type !== "confirmed") return;
        this.outgoing.delete(id);
        this.retireSending(roomId, id);
        this.session.attachments().confirmed(roomId, record.message, prepared);
      } }).catch(error => {
        // The original confirmation can precede the retry's timeout.
        if (!attempt.confirmed || this.outgoing.get(id) !== attempt || signal?.aborted) throw error;
        checkDestination(attempt.historyLineage);
        if (!messageRemoved(this.session.reading().history(roomId)?.changes, attempt.confirmed.seq)) {
          this.session.attachments().confirmed(roomId, attempt.confirmed, prepared);
        }
      });
      this.outgoing.delete(id);
    } finally { this.retireSending(roomId, id); }
  }

  /** Adds or redraws a send's row behind the ones that go out before it. */
  private showSending(roomId: string, sending: SendingMessage): void {
    const others = this.sending[roomId]?.filter(row => row.id !== sending.id) ?? [];
    this.sending = { ...this.sending, [roomId]: [...others, sending].sort((a, b) => Number(a.preparing) - Number(b.preparing)) };
    this.session.changed();
  }

  /** The next patch publishes the retirement with the confirmation, failure or change of writer. */
  private retireSending(roomId: string, id?: string): void {
    if (!this.sending[roomId]) return;
    const { [roomId]: rows, ...others } = this.sending;
    const rest = id === undefined ? undefined : rows.filter(row => row.id !== id);
    this.sending = rest?.length ? { ...others, [roomId]: rest } : others;
  }
  edit = (roomId: string, messageSeq: number, messageId: string, text: string, mentions: NonNullable<ChatOptions["mentions"]>): Promise<void> =>
    this.session.action(`edit-message:${roomId}:${messageId}`, () => this.session.request({ type: "edit_message", roomId, messageSeq, messageId, text, mentions }));
  delete = (roomId: string, messageSeq: number, messageId: string): Promise<void> =>
    this.session.action(`delete-message:${roomId}:${messageId}`, () => this.session.request({ type: "delete_message", roomId, messageSeq, messageId }));
  purgeHistory = (roomId: string): Promise<void> => this.session.action(`clear-history:${roomId}`, () => {
    const room = readableRoom(this.session.view().state?.channel.rooms, roomId);
    if (!room?.available) throw new Error("room_unavailable");
    return this.session.request({ type: "clear_history", roomId, throughSeq: room.lastMessageSeq });
  });
  clearLocalCache = (roomId: string, owner: AbortSignal): Promise<void> =>
    this.session.action(`clear-local-cache:${roomId}`, () => this.session.attachments().clearLocalCache(roomId, owner));
  loadHistory = (roomId: string, view: string, automatic?: { keepLatest: boolean }): Promise<void> => {
    const reading = this.session.reading();
    const before = reading.history(roomId)?.before(view);
    if (!automatic) {
      reading.get(roomId)?.reader.cancelFollow(view);
      reading.retryNow(roomId);
    }
    return reading.loadPage(roomId, { before, replace: false, view, ...automatic });
  };
  loadLatestHistory = async (roomId: string, view: string): Promise<void> => {
    const reading = this.session.reading(), current = reading.get(roomId);
    current?.reader.cancelFollow(view);
    if (!reading.history(roomId)?.away.includes(view)) return this.readLatest(roomId, view);
    if (current?.history) {
      await current.history.catch(() => {});
      if (reading.get(roomId) !== current || !current.reader.history.away.includes(view)) return;
    }
    await this.returnToLatest(roomId, view);
  };
  /** The newest messages stay loaded and up to date, so a view is back with them at once unless their own last read failed. */
  private async returnToLatest(roomId: string, view: string): Promise<void> {
    this.releasePlace(roomId, view);
    const newest = this.session.reading().history(roomId)?.paging;
    if (!newest || newest.refreshFailed) await this.readLatest(roomId, view);
  }
  leaveHistory = (roomId: string, view: string): void => {
    this.session.reading().get(roomId)?.reader.cancelFollow(view);
    this.releasePlace(roomId, view);
  };
  private releasePlace(roomId: string, view: string): void {
    if (this.session.reading().history(roomId)?.leave(view)) this.session.patch(this.historyView([roomId]));
  }
  private readLatest(roomId: string, view: string): Promise<void> {
    this.session.reading().retryNow(roomId);
    return this.session.reading().loadPage(roomId, { replace: false, view });
  }
  loadMessage = async (roomId: string, view: string, seq: number): Promise<void> => {
    this.session.reading().get(roomId)?.reader.cancelFollow(view);
    await this.ensureMessage(roomId, view, seq);
  };

  private async ensureMessage(roomId: string, view: string, seq: number, options: { signal?: AbortSignal; bindingId?: string } = {}): Promise<ChannelMessage> {
    const shown = () => this.session.reading().history(roomId)?.messagesIn(view)?.find(message => message.seq === seq);
    if (!shown()) await this.session.reading().loadPage(roomId, { before: seq + 1, replace: true, view }, options);
    options.signal?.throwIfAborted();
    const message = shown();
    if (!message) throw new Error("message_unavailable");
    return message;
  }

  findUnread = async (roomId: string, view: string, after: number, signal: AbortSignal): Promise<ChannelMessage | null> => {
    signal.throwIfAborted();
    const sessionId = this.session.view().sessionId;
    const room = this.session.view().state?.channel.rooms.find(room => room.id === roomId);
    const bindingId = room?.delivery?.bindingId;
    const reading = this.session.reading().get(roomId);
    reading?.reader.cancelFollow(view);
    const guard = () => {
      signal.throwIfAborted();
      if (this.session.view().connection !== "connected" || this.session.view().sessionId !== sessionId) throw new Error("disconnected");
      if (this.session.reading().get(roomId) !== reading || !this.session.reading().wanted().has(roomId)) throw new DOMException("Read cancelled", "AbortError");
      const current = readableRoom(this.session.view().state?.channel.rooms, roomId);
      if (!bindingId || !current?.available || current.delivery?.bindingId !== bindingId || !current.historyLineage) throw new Error("room_unavailable");
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      guard();
      let seq!: number | null;
      await this.session.request({ type: "history_seek", roomId, after }, { signal, bindingId, receive: record => {
        if (record.type === "history_seek_result") seq = record.seq;
      } });
      guard();
      if (seq === null) return null;
      try {
        const message = await this.ensureMessage(roomId, view, seq, { signal, bindingId });
        guard();
        return message;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "message_unavailable" || attempt === 1) throw error;
        after = seq;
      }
    }
    throw new Error("message_unavailable");
  };
}
