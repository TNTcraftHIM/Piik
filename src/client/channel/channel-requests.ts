import { waitForConnectionOperation } from "../webrtc/connection-operation";
import { debugError, debugEvent, debugOperation } from "../lib/debug";
import type { ChannelConversation } from "./conversation";
import { readableRoom, refusesReading, replyType, type ChannelCommand, type ChannelEvent, type ChannelRequest, type ChannelSnapshot, type ConversationReply, type DomainReplyResult, type WriterReply } from "./protocol";
import type { RoomReading } from "./room-reading";
import type { ChannelView } from "./types";

export const roomRequestTimeout = 10_000;
/** A full reply can wait behind a large channel snapshot. The liveness read has the same budget. */
export const channelReplyTimeout = 30_000;
const retryable = ["request_timeout", "unknown_outcome", "room_busy", "room_host_offline"] as const;
export const canRetryRoomRequest = (error: unknown): error is Error & { message: typeof retryable[number] } =>
  error instanceof Error && retryable.some(reason => reason === error.message);

export class ChannelCommandRejected extends Error {}

/** Why a request lost its room's writer: the writer went away, or the room has ended for this person. */
function writerLost(state: ChannelSnapshot | null, roomId: string | undefined): Error {
  const room = state?.channel.rooms.find(({ id }) => id === roomId);
  return new Error(room && !refusesReading(room) ? "room_host_offline" : "room_unavailable");
}

function conversationRequest(command: ChannelCommand) {
  switch (command.type) {
    case "chat": return { command, result: "confirmed" } as const;
    case "history": return { command, result: "history_page" } as const;
    case "history_seek": return { command, result: "history_seek_result" } as const;
    case "react": return { command, result: "reaction" } as const;
    case "edit_message": return { command, result: "message_edited" } as const;
    case "delete_message": return { command, result: "message_deleted" } as const;
    case "clear_history": return { command, result: "history_cleared" } as const;
  }
}

/** What request correlation uses from the session, which keeps the connection, room reading, the conversation engine and the view. */
export interface ChannelRequestsPort {
  view(): ChannelView;
  /** The connection now carrying the session: a request waits only on the connection it was sent on. */
  socket(): WebSocket | null;
  /** Whether this connection's server settles every Domain request itself, as its Welcome said. */
  answersEveryRequest(): boolean;
  reading(): Pick<RoomReading, "get" | "browsing">;
  conversation(): Pick<ChannelConversation, "send">;
  write(command: ChannelCommand & { requestId?: string }): void;
}

/**
 * The requests this page sends and the replies that settle them. It owns each request from its send until its reply,
 * its deadline or its signal settles it; a snapshot without its room binding, the lost connection and the session's
 * close fail it.
 */
export class ChannelRequests {
  private requests = new Map<string, {
    kind: ChannelCommand["type"]; expected: DomainReplyResult["type"]; roomId?: string; bindingId?: string;
    writerResult?: ConversationReply["record"]["type"]; seekAfter?: number;
    resolve(reply?: DomainReplyResult & { roomId?: string }): void; reject(error: Error): void; receive(record: WriterReply): void;
  }>();

  constructor(private readonly session: ChannelRequestsPort) {}

  /** The room's writer binding while this page can read it. */
  binding(roomId: string | undefined): string | undefined {
    const room = readableRoom(this.session.view().state?.channel.rooms, roomId);
    return room?.available ? room.delivery?.bindingId : undefined;
  }

  // Sample once per connection, from a prepared chat request through admission and runtime loading to its reply.
  private readonly sampledChats = new WeakSet<WebSocket>();

  // Each settled reply is checked against its command, which the compiler cannot follow through the waiting map.
  request = ((command, options) => {
    const socket = command.type === "chat" && this.session.socket();
    if (!socket || this.sampledChats.has(socket)) return this.send(command, options);
    this.sampledChats.add(socket);
    const started = performance.now(), finish = debugOperation("channel", "first-chat");
    let sent: number | undefined;
    const request = this.send(command, options, () => { sent = performance.now(); });
    const settle = (confirmed: boolean) => {
      const end = performance.now();
      if (sent === undefined) finish("unsent", { queueMs: end - started });
      else finish(confirmed ? "confirmed" : "unconfirmed", { queueMs: sent - started, replyMs: end - sent });
    };
    // Observe only this request. Return the original promise without another awaited step.
    void request.then(() => settle(true), () => settle(false));
    return request;
  }) as ChannelRequest;
  private async send(command: ChannelCommand, { roomId = this.commandRoom(command), signal, bindingId, begin, liveness, receive }: Parameters<ChannelRequest>[1] = {},
    sent?: () => void) {
    const reading = roomId ? this.session.reading().get(roomId) : undefined, socket = this.session.socket();
    const conversation = conversationRequest(command);
    const expectedBinding = conversation ? bindingId ?? this.binding(roomId) : undefined;
    if (conversation && reading) await (signal ? waitForConnectionOperation(signal, () => reading.ready) : reading.ready);
    signal?.throwIfAborted();
    if (bindingId && command.type !== "chat" && reading !== this.session.reading().get(roomId!)) throw new DOMException("Read cancelled", "AbortError");
    if (this.session.view().connection !== "connected" || this.session.socket() !== socket) throw new Error("disconnected");
    if (!conversation && socket?.readyState !== WebSocket.OPEN) throw new Error("disconnected");
    if (conversation && (!expectedBinding || this.binding(roomId) !== expectedBinding)) throw writerLost(this.session.view().state, roomId);
    const tracksRoomBinding = command.type === "browse" || command.type === "room_topology" || command.type === "publish"
      || command.type === "reconcile_screen" || command.type === "voice" || command.type === "set_paused"
      || command.type === "set_title" || command.type === "set_screen_direct_limit" || command.type === "start_watch";
    const replyBinding = expectedBinding ?? (tracksRoomBinding
      ? this.session.view().state?.channel.rooms.find(room => room.id === roomId)?.delivery?.bindingId : undefined);
    const requestId = crypto.randomUUID();
    const abort = () => {
      const request = this.requests.get(requestId);
      if (!request) return;
      this.retire(requestId);
      request.reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Read cancelled", "AbortError"));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise<(DomainReplyResult & { roomId?: string }) | undefined>((resolve, reject) => {
      // A server that answers every request settles each Domain request itself. Conversation commands, which its room's
      // writer answers, and the liveness read keep a deadline. Room allocation can wait behind directory updates
      // before the writer can register.
      const timeout = this.session.answersEveryRequest() && !conversation && !liveness ? undefined
        : conversation || command.type === "removable_rooms" || command.type === "profiles" || command.type === "create_room" ? channelReplyTimeout : roomRequestTimeout;
      const expire = () => { timer = setTimeout(() => { this.retire(requestId); reject(new Error("request_timeout")); }, timeout); };
      if (timeout !== undefined && !conversation) expire();
      this.requests.set(requestId, { resolve, reject, roomId, kind: command.type, expected: replyType(command), writerResult: conversation?.result,
        receive: record => {
          try { receive?.(record); }
          catch (error) {
            this.retire(requestId);
            reject(error instanceof Error ? error : new Error("invalid_response"));
          }
        },
        ...(replyBinding ? { bindingId: replyBinding } : {}),
        ...(command.type === "history_seek" ? { seekAfter: command.after } : {}) });
      begin?.(requestId);
      signal?.addEventListener("abort", abort, { once: true });
      // A conversation command leaves once the room runtime has loaded, and only then does its writer have to answer.
      if (conversation) void this.session.conversation().send(conversation.command, requestId, expectedBinding).then(() => {
        sent?.();
        if (this.requests.has(requestId)) expire();
      }, error => {
        if (!this.retire(requestId)) return;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
      else {
        if (command.type === "browse" && command.active) this.session.reading().browsing(command.roomId);
        this.session.write({ ...command, requestId });
      }
    }).catch((error: unknown) => {
      const details = { requestId, commandKind: command.type, roomId, bindingId: replyBinding,
        socketBufferedBytes: socket?.bufferedAmount };
      if (error instanceof DOMException && error.name === "AbortError") debugEvent("channel", "command-cancelled", details);
      else debugError("channel", "command-failed", error, details);
      throw error;
    }).finally(() => {
      this.retire(requestId);
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
  }

  /** Settles the request a Domain reply answers, and says whether a request waits under its id at all. */
  receive({ requestId, roomId, result }: Extract<ChannelEvent, { type: "reply" }>): boolean {
    const request = this.requests.get(requestId);
    if (!request) return false;
    if (request.kind !== "enter_room_code" && roomId !== undefined && request.roomId !== roomId) return true;
    // Only the writer confirms success; a terminal Domain failure can still end the wait.
    if (request.writerResult && result.type !== "error" && result.type !== "unknown_outcome") return true;
    this.retire(requestId);
    if (result.type === "error") request.reject(new ChannelCommandRejected(result.code));
    else if (result.type === "unknown_outcome") request.reject(new Error("unknown_outcome"));
    else if (result.type !== request.expected) request.reject(new Error("invalid_response"));
    else if (result.type === "done" && request.kind !== "enter_room_code") request.resolve();
    else request.resolve({ ...result, ...(roomId !== undefined && { roomId }) });
    return true;
  }

  /** The request with this id while it still waits for its reply. */
  waiting(requestId: string) {
    return this.requests.get(requestId);
  }

  /** Fails the request with this code while it still waits. */
  reject(requestId: string, code: string): void {
    const request = this.requests.get(requestId);
    if (request && this.retire(requestId)) request.reject(new Error(code));
  }

  /** Stops waiting for the request's reply; false when it no longer waited. */
  retire(requestId: string): boolean {
    return this.requests.delete(requestId);
  }

  /** Fails every request still waiting with this message. */
  rejectAll(message: string): void {
    for (const [requestId, request] of this.requests) { this.retire(requestId); request.reject(new Error(message)); }
  }

  /** Fails the requests sent on a room binding this snapshot no longer offers the page. */
  update(state: ChannelSnapshot): void {
    for (const [id, request] of this.requests) {
      const room = readableRoom(state.channel.rooms, request.roomId);
      if (!request.bindingId || room?.available && room.delivery?.bindingId === request.bindingId) continue;
      this.retire(id);
      request.reject(writerLost(state, request.roomId));
    }
  }

  /** Whether a browse of this room still waits for its reply. */
  browsePending(roomId: string): boolean {
    return [...this.requests.values()].some(request => request.roomId === roomId && request.kind === "browse");
  }

  /** Cancels the room's browse and history seeks still waiting for their replies. */
  cancelReads(roomId: string): void {
    for (const [requestId, request] of this.requests) if (request.roomId === roomId && (request.kind === "browse" || request.seekAfter !== undefined)) {
      this.retire(requestId);
      request.reject(new DOMException("Read cancelled", "AbortError"));
    }
  }

  /** The waiting requests, for the session snapshot. */
  diagnosticState() {
    return [...this.requests].map(([requestId, { kind, roomId, bindingId }]) => ({ requestId, kind, roomId, bindingId }));
  }

  private commandRoom(command: ChannelCommand): string | undefined {
    if ("roomId" in command) return command.roomId;
    if (command.type === "publish") return command.publication.roomId;
    if ("publicationId" in command) return this.session.view().state?.publications.find(value => value.id === command.publicationId)?.roomId;
    return undefined;
  }
}
