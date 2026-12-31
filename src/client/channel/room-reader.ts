import { anySignal } from "../lib/abort-signal";
import { beginHistoryPage, RoomHistory, type CompletedPage, type HistoryRefresh, type HistoryPage, type PageRead, type PendingPage } from "./room-history";
import { memberName } from "./member-name";
import type { RoomPictures } from "./room-pictures";
import { RoomInteractionSession, type RoomInteraction } from "../lib/room-interactions";
import { MAX_CHAT_CODE_POINTS, type ReactionId } from "../../shared/room-interactions";
import type { ChannelCommand, ChannelMessage, ConversationReply, SourceReactionSnapshot } from "./protocol";

type InteractionCommand = Extract<ChannelCommand, { type: "interaction_ready" | "react" }>;
type InteractionReply = Extract<ConversationReply["record"], { type: "interaction_ready" | "reaction" | "error" }>;

interface RoomReaderOptions {
  requestPage(before: number | undefined, signal: AbortSignal, begin: (latestThrough?: number) => void,
    receive: (record: HistoryPage) => void): Promise<void>;
  applyPage(history: RoomHistory, page: CompletedPage): void;
  send(command: InteractionCommand, requestId: string): Promise<void>;
  nextReactionNonce(): number;
  interactionChanged(): void;
  feedback(event: RoomInteraction): void;
  userName(userId: string): string | undefined;
  sourceReactions(snapshot: SourceReactionSnapshot): void;
  /** The room's pictures, which outlive this reader's binding. */
  pictures(): RoomPictures;
}

/** One reader per room binding, re-admitted on each connection. */
export class RoomReader {
  private page?: PendingPage;
  readonly history = new RoomHistory(() => this.page, () => this.options.pictures());
  /** The copy of the room this history was read from, and the binding whose writer last confirmed it. */
  copy?: { lineage: string; creator: string; bindingId: string };

  async readPage(read: PageRead, signal?: AbortSignal): Promise<HistoryRefresh | undefined> {
    const controller = new AbortController();
    const lifetime = signal ? anySignal([signal, controller.signal]) : controller.signal;
    const finish = () => { if (this.page?.controller === controller) this.page = undefined; };
    // A view can close while the request is still waiting for the room to admit it.
    const page = this.page = beginHistoryPage(read, this.bindingId, controller, this.history.messagesIn(read.view));
    lifetime.addEventListener("abort", finish, { once: true });
    try {
      await this.options.requestPage(read.before, lifetime, latestThrough => {
        if (read.before === undefined) page.latestThrough = latestThrough;
      }, record => {
        const complete = this.history.completePage(record);
        if (!complete) throw new Error("incomplete_history");
        this.options.applyPage(this.history, complete);
        finish();
      });
      return page.tail;
    } finally {
      finish();
      lifetime.removeEventListener("abort", finish);
      controller.abort();
    }
  }

  /** The views that return to the newest messages once their sends are confirmed, until the person navigates elsewhere. */
  private readonly follows = new Map<string, object>();

  cancelFollow(view: string): void { this.follows.delete(view); }

  async followAfterSend(view: string, sent: Promise<void>, pendingPage: () => Promise<void> | undefined, follow: () => Promise<void>): Promise<void> {
    const wish = this.follows.get(view) ?? {};
    this.follows.set(view, wish);
    await sent;
    // An older page on its way would take the view back.
    await pendingPage()?.catch(() => {});
    if (this.follows.get(view) === wish) await follow();
  }

  private interactionSession?: RoomInteractionSession;
  private admission?: { userId: string; readyRequestId?: string };

  constructor(readonly roomId: string, readonly bindingId: string, private readonly options: RoomReaderOptions, previous?: RoomReader) {
    if (!previous?.copy) return;
    this.history.adopt(previous.history);
    this.copy = previous.copy;
  }

  get interaction(): RoomInteractionSession | undefined { return this.interactionSession; }

  admit(userId: string): void {
    if (this.admission) return;
    this.admission = { userId };
    if (!this.interactionSession) {
      this.interactionSession = new RoomInteractionSession(this.send, Date.now, this.options.feedback);
      this.options.interactionChanged();
    }
    this.interactionSession?.authenticated(userId);
  }

  private send: ConstructorParameters<typeof RoomInteractionSession>[0] = message => {
    const admission = this.admission;
    if (!admission) return false;
    const roomId = this.roomId;
    let command: InteractionCommand, requestId: string;
    let nonce: number | undefined;
    if (message.type === "subscribe-room-interactions") {
      requestId = crypto.randomUUID();
      admission.readyRequestId = requestId;
      command = { type: "interaction_ready", roomId };
    } else {
      const { payload, contentTarget: target } = message;
      requestId = message.requestId;
      nonce = message.nonce ?? this.options.nextReactionNonce();
      command = { type: "react", roomId, reaction: payload.reaction, nonce,
        target: target ? "messageSeq" in target
          ? { type: "message", messageSeq: target.messageSeq, messageId: target.messageId }
          : { type: "source", source: target.source }
          : { type: "person", userId: payload.targetPeerId ?? admission.userId },
      };
    }
    void this.options.send(command, requestId).then(() => {
      if (this.admission?.readyRequestId === requestId) this.interactionSession?.subscribed();
    }, () => {
      if (this.admission === admission) this.undelivered(requestId);
    });
    return nonce === undefined ? true : { nonce };
  };

  hasPendingInteraction(requestId: string): boolean {
    return this.admission?.readyRequestId === requestId || this.interactionSession?.getSnapshot().pending?.requestId === requestId;
  }

  receiveInteraction(requestId: string | undefined, record: InteractionReply): boolean {
    const interaction = this.interactionSession;
    if (!interaction) return false;
    switch (record.type) {
      case "interaction_ready": {
        const admission = this.admission;
        if (!requestId || admission?.readyRequestId !== requestId) return true;
        delete admission.readyRequestId;
        interaction.setSupportedReactions(record.reactionIds);
        interaction.receive({ type: "room-interactions-ready", serverTime: record.serverTime });
        for (const snapshot of record.sourceReactions) this.options.sourceReactions(snapshot);
        return true;
      }
      case "reaction": {
        if (record.snapshot?.type === "source") this.options.sourceReactions(record.snapshot);
        const event = record.event;
        if (!event) {
          if (requestId) interaction.confirm(requestId, record.nonce);
          return true;
        }
        const { senderUserId, target } = event;
        interaction.receive({ type: "room-interaction", id: event.id, requestId, occurredAt: event.occurredAt,
          sender: { peerId: senderUserId, displayName: memberName(senderUserId, this.options.userName(senderUserId)) },
          payload: { kind: "reaction", reaction: event.reaction as ReactionId,
            ...(target.type === "person" ? { targetPeerId: target.userId } : {}) },
          ...(target.type === "message" ? { contentTarget: { messageSeq: target.messageSeq, messageId: target.messageId } }
            : target.type === "source" ? { contentTarget: { source: target.source } } : {}) });
        return true;
      }
      case "error":
        if (requestId) this.settle(requestId, true);
        return true;
    }
  }

  /** An undelivered reply leaves the reaction eligible for a retry with its original nonce. */
  undelivered(requestId: string): void {
    this.settle(requestId);
  }

  private settle(requestId: string, rejected = false): void {
    if (this.admission?.readyRequestId === requestId) this.clearInteraction();
    else if (rejected) this.interactionSession?.receive({ type: "room-interaction-rejected", requestId });
    else this.interactionSession?.undelivered(requestId);
  }

  receiveLiveMessage(message: ChannelMessage): void {
    const interaction = this.interactionSession;
    if (!interaction) return;
    const displayName = memberName(message.userId, message.archivedAuthorName ?? this.options.userName(message.userId));
    const points = Array.from(message.text.replace(/\s+/gu, " ").normalize("NFC").trim());
    const text = points.length > MAX_CHAT_CODE_POINTS ? `${points.slice(0, MAX_CHAT_CODE_POINTS - 1).join("")}…` : points.join("");
    const mentioned = new Set<string>();
    for (const mention of message.mentions ?? []) mentioned.add(mention.userId);
    if (message.reply?.notify && "userId" in message.reply) mentioned.add(message.reply.userId);
    interaction.receiveConfirmedChat({
      type: "room-interaction", id: message.id, occurredAt: message.time, messageSeq: message.seq,
      sender: { peerId: message.userId, displayName }, payload: { kind: "chat", text },
      ...(mentioned.size ? { mentionedUserIds: [...mentioned] } : {}),
    });
  }

  removeMessages(removed: (seq: number) => boolean): void {
    this.interactionSession?.removeMessages(removed);
  }

  disconnect(): void {
    this.follows.clear();
    this.admission = undefined;
    this.interactionSession?.disconnected();
  }

  close(reason?: Error): void {
    this.page?.controller.abort(reason);
    this.follows.clear();
    this.clearInteraction();
  }

  private clearInteraction(): void {
    this.admission = undefined;
    const interaction = this.interactionSession;
    if (!interaction) return;
    this.interactionSession = undefined;
    interaction.close();
    this.options.interactionChanged();
  }
}
