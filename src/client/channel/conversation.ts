import { loadRoomHosting } from "./hosting";
import type { HostedRoom } from "../../../crates/browser/src/hosting-contract";
import { conversationCommandPacket, noticeFanout, requireConversationDelivery, type ConversationCommand, type ChannelSnapshot, type ConversationAddress, type ConversationNotice, type ConversationReply, type ReceivedConversation, type ReceivedRecord, type ConversationPacket } from "./protocol";

type Runtime = Awaited<ReturnType<typeof loadRoomHosting>>;

interface Context { sessionId: string | null; state: ChannelSnapshot | null; connected: boolean; socket?: WebSocket | null }
interface ConversationOptions {
  context(): Context;
  host(roomId: string): HostedRoom | undefined;
  /** The runtime has loaded, before anything that waited for it goes on. */
  loaded?(): void;
  /** The runtime cannot be loaded. The next attempt loads it again. */
  failed?(error: unknown): void;
  pending?(requestId: string, bindingId: string): boolean;
  /** `readers` stand in place of the packet's own recipient, for a Domain that sends a notice on to each of them. */
  send(packet: ConversationPacket, requestId?: string, readers?: string[]): void;
  reply(reply: ReceivedRecord): void;
  projection?(roomId: string, output: unknown): void;
}

/** Browser I/O for the shared Rust conversation protocol and the session's one load of its runtime. Callers own requests. */
export class ChannelConversation {
  private initialization: Promise<Runtime> | undefined;
  private runtime: Runtime | undefined;
  /** Replaces the running download of the runtime. */
  retryDownload?: () => void;
  constructor(private options: ConversationOptions) {}

  private async ready() {
    const initialization = this.initialization;
    if (!initialization) throw new Error("disconnected");
    const value = await initialization;
    if (this.initialization !== initialization) throw new Error("disconnected");
    return value;
  }

  /** Starts the load. One that runs or has succeeded stays, whatever attempts begin meanwhile. */
  initialize(): void {
    if (this.initialization) return;
    const initialization: Promise<Runtime> = this.initialization = loadRoomHosting().then(async runtime => {
      if (this.initialization !== initialization) throw new Error("disconnected");
      this.retryDownload = () => {
        if (this.initialization === initialization && !this.runtime) runtime.retryRuntimeDownload();
      };
      await runtime.initializeRuntime();
      if (this.initialization !== initialization) throw new Error("disconnected");
      this.retryDownload = undefined;
      this.runtime = runtime;
      this.options.loaded?.();
      return runtime;
    });
    void initialization.catch(error => {
      if (this.initialization !== initialization) return;
      this.retryDownload = undefined;
      this.initialization = undefined;
      this.runtime = undefined;
      this.options.failed?.(error);
    });
  }

  get loading(): boolean { return !!this.initialization && !this.runtime; }

  forwardingBudget() { return this.runtime && new this.runtime.ForwardingBudget(); }
  limitedCopies() { return this.runtime && new this.runtime.LimitedCopies(); }

  async send(command: ConversationCommand, requestId: string, bindingId?: string): Promise<void> {
    await this.ready();
    if (bindingId && !this.options.pending?.(requestId, bindingId)) throw new DOMException("Request cancelled", "AbortError");
    const { state, sessionId, connected } = this.options.context();
    if (!connected || !sessionId) throw new Error("disconnected");
    const delivery = requireConversationDelivery(state?.channel.rooms.find(room => room.id === command.roomId));
    if (bindingId && delivery.bindingId !== bindingId) throw new Error("room_unavailable");
    this.options.send(conversationCommandPacket(command, delivery, sessionId, requestId), requestId);
  }

  async receive(packet: ConversationPacket): Promise<void> {
    const { socket } = this.options.context();
    const runtime = await this.ready();
    if (socket !== this.options.context().socket) return;
    const { state, sessionId, connected } = this.options.context();
    if (!connected || !state || !sessionId) throw new Error("disconnected");
    const rooms = state.channel.rooms.map(({ id, can, available, delivery }) => ({ id, can, available, delivery }));
    const sessions = state.sessions.map(({ id }) => ({ id }));
    const view = { channel: { rooms }, sessions };
    const address = JSON.parse(runtime.verify_conversation(JSON.stringify(packet), sessionId, JSON.stringify(view))) as ReceivedConversation;
    if (address.role === "ignored") return;
    if (address.role !== "command") {
      this.options.reply(address);
      return;
    }
    const host = this.options.host(address.roomId);
    if (!host) throw new Error("room_host_offline");
    const { replies, broadcast } = await host.dispatchPeer(packet, Date.now(), undefined, output => {
      const current = this.options.context();
      if (socket === current.socket && current.connected && current.sessionId === sessionId && this.options.host(address.roomId) === host
        && current.state?.channel.rooms.find(room => room.id === address.roomId)?.delivery?.bindingId === address.bindingId) {
        this.options.projection?.(address.roomId, output);
      }
    });
    await this.sendHostReplies(host, replies, socket);
    if (broadcast && this.currentWriter(host, broadcast, socket)) {
      const readers = await host.broadcastRecipients(broadcast.recipient);
      if (this.currentWriter(host, broadcast, socket)) this.sendNotice(broadcast, readers);
    }
  }

  /** One notice to its readers, with as few copies as this Domain takes: a picture in it is most of what a writer sends. */
  private sendNotice(notice: ConversationNotice, recipients: string[]): void {
    const fits = recipients.length > 1 && this.options.context().state?.channel.conversationFanout ? noticeFanout(notice) : 1;
    for (let at = 0; at < recipients.length; at += fits) {
      const readers = recipients.slice(at, at + fits);
      if (readers.length > 1) this.options.send(notice, undefined, readers);
      else this.options.send({ ...notice, recipient: readers[0] });
    }
  }

  private currentWriter(host: HostedRoom, reply: ConversationAddress, socket: Context["socket"]): boolean {
    const current = this.options.context();
    return socket === current.socket && this.options.host(reply.roomId) === host && current.connected && current.sessionId === reply.sender
      && current.state?.channel.rooms.find(room => room.id === reply.roomId)?.delivery?.bindingId === reply.bindingId;
  }

  async sendHostReplies(host: HostedRoom, replies: (ConversationReply | ConversationNotice)[], socket = this.options.context().socket): Promise<void> {
    await this.ready();
    for (const reply of replies) {
      if (this.currentWriter(host, reply, socket))
        this.options.send(reply);
    }
  }

  close(): void {
    this.initialization = undefined;
    this.runtime = undefined;
    this.retryDownload = undefined;
  }
}
