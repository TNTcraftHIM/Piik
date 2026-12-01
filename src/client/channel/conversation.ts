import { loadRoomHosting } from "./hosting";
import type { HostedRoom } from "../../../prototype/channel-browser/src/hosting-contract";
import { requireConversationDelivery, type ChannelCommand, type ChannelSnapshot, type ConversationAddress, type ConversationNotice, type ConversationReply, type ReceivedConversation, type ReceivedRecord, type ConversationPacket } from "./protocol";

type Runtime = Awaited<ReturnType<typeof loadRoomHosting>>;

interface Context { sessionId: string | null; state: ChannelSnapshot | null; connected: boolean }
interface ConversationOptions {
  context(): Context;
  host(roomId: string): HostedRoom | undefined;
  pending?(requestId: string, bindingId: string): boolean;
  send(packet: ConversationPacket, requestId?: string): void;
  file(peer: string, control: string): void;
  watch?(peer: string, control: string): void;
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
    this.initialization ??= (async () => {
      const runtime = await loadRoomHosting();
      await runtime.initializeRuntime();
      return runtime;
    })();
    this.runtime = await this.ready();
  }

  fileAvailabilityLimit() { return this.runtime?.file_availability_limit() ?? 0; }

  forwardingBudget() { return this.runtime && new this.runtime.ForwardingBudget(); }

  async fileFrame(control: string): Promise<string> {
    const runtime = await this.ready();
    return new TextDecoder().decode(runtime.encode_control(JSON.stringify({ kind: "file", body: JSON.parse(control) })));
  }

  async send(command: Extract<ChannelCommand, { type: "chat" | "history" | "history_seek" | "edit_message" | "delete_message" | "clear_history" | "react" | "interaction_ready" }>, requestId: string, bindingId?: string): Promise<void> {
    await this.ready();
    if (bindingId && !this.options.pending?.(requestId, bindingId)) throw new DOMException("Request cancelled", "AbortError");
    const { state, sessionId, connected } = this.options.context();
    if (!connected || !sessionId) throw new Error("disconnected");
    const delivery = requireConversationDelivery(state?.channel.rooms.find(room => room.id === command.roomId));
    if (bindingId && delivery.bindingId !== bindingId) throw new Error("room_unavailable");
    const { roomId, ...body } = command;
    const packet: ConversationPacket = {
      roomId, bindingId: delivery.bindingId, sender: sessionId, recipient: delivery.hostSessionId, requestId, command: body,
    };
    this.options.send(packet, requestId);
  }

  async receiveControl(peer: string, frame: string): Promise<void> {
    const runtime = await this.ready();
    const control = JSON.parse(runtime.decode_control(new TextEncoder().encode(frame))) as { kind: "file" | "watch"; body: unknown };
    if (control.kind === "file") this.options.file(peer, JSON.stringify(control.body));
    else if (control.kind === "watch") this.options.watch?.(peer, JSON.stringify(control.body));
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
    await Promise.allSettled(replies.map(async reply => {
      if (this.currentWriter(host, reply))
        this.options.send(reply);
    }));
  }

  close(): void {
    this.initialization = undefined;
    this.runtime = undefined;
  }
}
