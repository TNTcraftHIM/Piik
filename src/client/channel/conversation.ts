import { loadRoomHosting } from "./hosting";
import type { HostedRoom } from "../../../crates/browser/src/hosting-contract";
import { conversationCommandPacket, requireConversationDelivery, type ConversationCommand, type ChannelSnapshot, type ConversationAddress, type ConversationNotice, type ConversationReply, type ReceivedConversation, type ReceivedRecord, type ConversationPacket } from "./protocol";

type Runtime = Awaited<ReturnType<typeof loadRoomHosting>>;

interface Context { sessionId: string | null; state: ChannelSnapshot | null; connected: boolean }
interface ConversationOptions {
  context(): Context;
  host(roomId: string): HostedRoom | undefined;
  pending?(requestId: string, bindingId: string): boolean;
  send(packet: ConversationPacket, requestId?: string): void;
  reply(reply: ReceivedRecord): void;
  projection?(roomId: string, output: unknown): void;
}

/** Browser I/O for the shared Rust conversation protocol. Callers own requests. */
export class ChannelConversation {
  private initialization: Promise<Runtime> | undefined;
  private runtime: Runtime | undefined;
  constructor(private options: ConversationOptions) {}

  private async ready() {
    const initialization = this.initialization;
    if (!initialization) throw new Error("disconnected");
    const value = await initialization;
    if (this.initialization !== initialization) throw new Error("disconnected");
    return value;
  }

  async initialize(): Promise<void> {
    if (!this.initialization) {
      // A failed load is not an initialized runtime; the next attempt loads again.
      const initialization: Promise<Runtime> = (async () => {
        const runtime = await loadRoomHosting();
        try { await runtime.initializeRuntime(); }
        catch (error) {
          const unsupported = error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError;
          throw new Error(unsupported ? "webassembly_unavailable" : "room_runtime_unavailable", { cause: error });
        }
        return runtime;
      })().catch((error) => {
        if (this.initialization === initialization) this.initialization = undefined;
        throw error;
      });
      this.initialization = initialization;
    }
    this.runtime = await this.ready();
  }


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
    const runtime = await this.ready();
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
      if (current.connected && current.sessionId === sessionId && this.options.host(address.roomId) === host
        && current.state?.channel.rooms.find(room => room.id === address.roomId)?.delivery?.bindingId === address.bindingId) {
        this.options.projection?.(address.roomId, output);
      }
    });
    await this.sendHostReplies(host, replies);
    if (broadcast && this.currentWriter(host, broadcast)) {
      const recipients = await host.broadcastRecipients(broadcast.recipient);
      await this.sendHostReplies(host, recipients.map(recipient => ({ ...broadcast, recipient })));
    }
  }

  private currentWriter(host: HostedRoom, reply: ConversationAddress): boolean {
    const current = this.options.context();
    return this.options.host(reply.roomId) === host && current.connected && current.sessionId === reply.sender
      && current.state?.channel.rooms.find(room => room.id === reply.roomId)?.delivery?.bindingId === reply.bindingId;
  }

  async sendHostReplies(host: HostedRoom, replies: (ConversationReply | ConversationNotice)[]): Promise<void> {
    await this.ready();
    for (const reply of replies) {
      if (this.currentWriter(host, reply))
        this.options.send(reply);
    }
  }

  close(): void {
    this.initialization = undefined;
    this.runtime = undefined;
  }
}
