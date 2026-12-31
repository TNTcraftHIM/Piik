import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelConversation } from "../src/client/channel/conversation";
import * as hosting from "../src/client/channel/hosting";
import type { HostedRoom, PeerDelivery } from "../crates/browser/src/hosting-contract";
import { noticeFanout, encodeChannelCommand, type ChannelSnapshot, type ConversationReply, type ConversationPacket } from "../src/client/channel/protocol";
import { CHANNEL_EVENT_BYTES, CONVERSATION_FRAME_BYTES } from "../src/shared/core-limits";
import { readFile } from "node:fs/promises";

afterEach(() => vi.restoreAllMocks());

function conversationState(host: string, sender: string, binding: string, domain: string): ChannelSnapshot {
  return { channel: { id: domain, name: "Friends", icon: "couch", ownerId: host, roomCreationPolicy: "ordinary", askUnnamedMemberName: false, hostingMode: "lightweight", can: [], managedRoomIds: [], removableRooms: [], historyWindow: 100, userCount: 2,
    rooms: [{
      id: "room", name: "Room", icon: "couch", creatorId: host, access: "public", hidden: false, hasPassword: false,
      voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, can: ["read", "manage", "moderate", "remove"], available: true,
      reading: true, participantSessionIds: [host, sender], lastMessageSeq: 0, fileActivity: [], capabilities: { attachments: true },
      delivery: { hostSessionId: host, bindingId: binding },
    }] }, sessions: [], users: [], files: [], publications: [], voice: [], subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [], iceServers: [], pairs: [],
  };
}

test("the Browser room host fans out Core-selected reactions and suppresses an acknowledged nonce retry", async () => {
  const state = conversationState("host", "source", "binding", "domain");
  const sent: ConversationPacket[] = [];
  const event = { id: "event", occurredAt: 1000, senderUserId: "user", reaction: "heart", target: { type: "message" as const, messageSeq: 1, messageId: "message" } };
  const snapshot = { type: "message" as const, messageId: "message", messageSeq: 1, revision: 1, counts: { heart: 1 } };
  let record: ConversationReply["record"] = { type: "interaction_ready", serverTime: 1000, reactionIds: ["heart"], sourceReactions: [] };
  let broadcast: ConversationReply["record"] | null = null;
  const host = { broadcastRecipients: vi.fn(async () => ["second", "third"]),
    dispatchPeer: vi.fn(async (packet: ConversationPacket) => {
      const { command: _command, ...request } = packet;
      const reply = { ...request, sender: "host", recipient: "source", record };
      return { replies: [reply], broadcast: broadcast && { ...request, sender: "host", recipient: "source", notice: broadcast } };
    }),
  } as unknown as HostedRoom;
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: async () => {},
    verify_conversation: (json: string) => JSON.stringify({ ...JSON.parse(json), role: "command" }),
    encode_control: (json: string) => new TextEncoder().encode(json), decode_control: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const conversation = new ChannelConversation({ context: () => ({ sessionId: "host", state, connected: true }), host: () => host,
    send: packet => { sent.push(packet); }, reply: vi.fn() });
  conversation.initialize();
  const receive = async (command: object) => conversation.receive({
    roomId: "room", bindingId: "binding", sender: "source", recipient: "host", requestId: "original-id", command,
  });
  try {
    await receive({ type: "interaction_ready" });
    expect(sent.map(packet => packet.recipient)).toEqual(["source"]);
    expect(host.broadcastRecipients).not.toHaveBeenCalled();
    sent.length = 0;
    record = broadcast = { type: "reaction", nonce: 1, event, snapshot };
    const click = { type: "react", nonce: 1, target: event.target, reaction: "heart" };
    vi.mocked(host.broadcastRecipients).mockImplementationOnce(async () => {
      expect(sent.map(packet => packet.recipient)).toEqual(["source"]);
      return ["second", "third"];
    });
    await receive(click);
    const replies = sent.map(packet => packet as ConversationReply);
    expect(replies.map(reply => reply.recipient).sort()).toEqual(["second", "source", "third"]);
    for (const reply of replies) expect(reply).toMatchObject({ requestId: "original-id", sender: "host", [reply.recipient === "source" ? "record" : "notice"]: record });
    expect(sent.every(packet => packet.sender === "host")).toBe(true);

    sent.length = 0;
    // Core owns replay suppression; the carrier forwards only its current reply.
    record = { type: "reaction", nonce: 1, event: null, snapshot: null };
    broadcast = null;
    await receive(click);
    expect(sent.map(packet => packet.record)).toEqual([record]);
    expect(host.broadcastRecipients).toHaveBeenCalledExactlyOnceWith("source");

    record = broadcast = { type: "reaction", nonce: 2, event, snapshot };
    sent.length = 0;
    vi.mocked(host.broadcastRecipients).mockRejectedValueOnce(new Error("readers unavailable"));
    await expect(receive({ ...click, nonce: 2 })).rejects.toThrow("readers unavailable");
    expect(sent).toEqual([
      expect.objectContaining({ recipient: "source", requestId: "original-id", record }),
    ]);
  } finally { conversation.close(); }
});

test("the Browser room host hands a Domain that fans out one frame for as many readers as fit", async () => {
  const state = conversationState("host", "source", "binding", "domain");
  const readers = Array.from({ length: 11 }, () => crypto.randomUUID()), source = crypto.randomUUID();
  let recipients = readers, data = "";
  const copy = (packet: object) => new TextEncoder().encode(encodeChannelCommand({ type: "conversation", packet: packet as ConversationPacket })).byteLength;
  const host = { broadcastRecipients: async () => recipients,
    dispatchPeer: async ({ command: _command, ...request }: ConversationPacket) => {
      const address = { ...request, sender: "host", recipient: source }, message = { text: "\u754c", inlineImages: { picture: { data } } };
      return { replies: [{ ...address, record: { type: "confirmed", message } }], broadcast: { ...address, notice: { type: "live_message", message } } };
    },
  } as unknown as HostedRoom;
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ initializeRuntime: async () => {},
    verify_conversation: (json: string) => JSON.stringify({ ...JSON.parse(json), role: "command" }),
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  // Every frame in the order it leaves: the readers it is for, and the recipient its packet names.
  const sent: [string[], string][] = [];
  let frame = 0;
  const conversation = new ChannelConversation({ context: () => ({ sessionId: "host", state, connected: true }), host: () => host, reply: vi.fn(),
    send: (packet, _requestId, named) => {
      // It throws for a frame over the limit.
      if (named) encodeChannelCommand({ type: "conversation_fanout", packet, recipients: named });
      frame = copy(packet);
      expect(frame * (named?.length ?? 1)).toBeLessThanOrEqual(CHANNEL_EVENT_BYTES);
      sent.push([named ?? [packet.recipient], packet.recipient]);
    } });
  conversation.initialize();
  const post = async () => {
    sent.length = 0;
    await conversation.receive({ roomId: "room", bindingId: "binding", sender: source, recipient: "host", requestId: "send", command: { type: "chat" } });
    expect(sent.shift()).toEqual([[source], source]);
    return sent;
  };
  const alone = readers.map(reader => [[reader], reader]);
  try {
    // A Domain from before the fan-out, and one that a reconnect replaced it with.
    expect(await post()).toEqual(alone);
    state.channel.conversationFanout = true;
    expect(await post()).toEqual([[readers, source]]);
    data = "A".repeat(700_000);
    expect(await post()).toEqual([[readers.slice(0, 5), source], [readers.slice(5, 10), source], [[readers[10]], readers[10]]]);
    // A notice that fills its frame has no room for names.
    data += "A".repeat(CONVERSATION_FRAME_BYTES - frame);
    expect(await post()).toEqual(alone);
    expect(frame).toBe(CONVERSATION_FRAME_BYTES);
    data = "";
    recipients = readers.slice(0, 1);
    expect(await post()).toEqual(alone.slice(0, 1));
    recipients = [];
    expect(await post()).toEqual([]);
  } finally { conversation.close(); }
});

test("conversation uses Domain delivery without peers and checks sender, recipient and binding", async () => {
  const rust = await import("../crates/browser/pkg/piik_browser.js");
  await rust.default({ module_or_path: await readFile("crates/browser/pkg/piik_browser_bg.wasm") });
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ ...rust,
    initializeRuntime: async () => {},
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const [host, sender, binding, domain] = [1, 2, 3, 4].map(value => `00000000-0000-0000-0000-${String(value).padStart(12, "0")}`);
  let state = conversationState(host, sender, binding, domain);
  const requests: ConversationPacket[] = [], replies: ConversationPacket[] = [], received = vi.fn();
  const dispatchPeer = vi.fn(async (packet: ConversationPacket) => {
    const { command: _command, ...address } = packet;
    return { replies: [{ ...address, sender: host, recipient: sender, record: { type: "history_page", messages: [], hasMore: false, oldestSeq: null, before: null } }], broadcast: null };
  });
  const roomHost = { dispatchPeer } as unknown as HostedRoom;
  const reader = new ChannelConversation({ context: () => ({ sessionId: sender, state, connected: true }),
    host: () => undefined, reply: received, send: packet => { requests.push(packet); } });
  const owner = new ChannelConversation({ context: () => ({ sessionId: host, state, connected: true }),
    host: () => roomHost, reply: vi.fn(), send: packet => { replies.push(packet); } });
  owner.initialize(); reader.initialize();
  state.sessions = [{ id: host, userId: host, online: true, ...PRODUCT_VERSION },
    { id: sender, userId: sender, online: true, ...PRODUCT_VERSION }];
  try {
    await reader.send({ type: "history", roomId: "room" }, "request");
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty("remainingHops");
    await owner.receive(requests[0]);
    expect(dispatchPeer).toHaveBeenCalledOnce();
    await reader.receive(replies[0]);
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room", bindingId: binding, sender: host,
      recipient: sender, requestId: "request", record: { type: "history_page", messages: [], hasMore: false, oldestSeq: null, before: null } }));
    await expect(reader.receive(requests[0])).rejects.toBe("invalid_conversation_scope");
    await expect(owner.receive({ ...requests[0], sender: crypto.randomUUID() })).rejects.toBe("session_expired");
    state = { ...state, channel: { ...state.channel, rooms: state.channel.rooms.map(room => ({ ...room,
      delivery: { ...room.delivery!, bindingId: domain },
    })) } };
    await expect(owner.receive(requests[0])).rejects.toBe("invalid_conversation_scope");
    expect(dispatchPeer).toHaveBeenCalledOnce();
    expect(state.pairs).toEqual([]);
  } finally { owner.close(); reader.close(); }
});

test("Web sends distinguish access, reachability and a cancelled reader", async () => {
  const state = conversationState("host", "reader", "binding", "domain");
  const [room] = state.channel.rooms;
  const pending = vi.fn(() => true), send = vi.fn();
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: async () => {},
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const conversation = new ChannelConversation({ context: () => ({ sessionId: "reader", state, connected: true }),
    host: () => undefined, pending, send, reply: vi.fn() });
  const history = { type: "history", roomId: room.id } as const;

  try {
    conversation.initialize();

    state.channel.rooms = [{ ...room, reading: false }];
    pending.mockReturnValueOnce(false);
    await expect(conversation.send(history, "left-room", room.delivery!.bindingId)).rejects.toMatchObject({ name: "AbortError" });

    state.channel.rooms = [{ ...room, access: "private", can: [], delivery: undefined }];
    await expect(conversation.send(history, "revoked")).rejects.toThrow(/^room_access_required$/);

    state.channel.rooms = [{ ...room, available: false }];
    await expect(conversation.send(history, "offline")).rejects.toThrow(/^room_host_offline$/);

    state.channel.rooms = [room];
    await expect(conversation.send(history, "rebound", "previous-binding")).rejects.toThrow(/^room_unavailable$/);

    state.channel.rooms = [{ ...room, delivery: undefined }];
    await expect(conversation.send(history, "no-delivery")).rejects.toThrow(/^room_unavailable$/);

    state.channel.rooms = [];
    await expect(conversation.send(history, "hidden")).rejects.toThrow(/^room_unavailable$/);
    await expect(conversation.send({ ...history, roomId: "unknown" }, "unknown")).rejects.toThrow(/^room_unavailable$/);

    expect(send).not.toHaveBeenCalled();
  } finally { conversation.close(); }
});

test("retiring a room during a conversation commit does not read or broadcast from its released host", async () => {
  const state = conversationState("host", "source", "binding", "domain");
  const record: ConversationReply["record"] = { type: "reaction", nonce: 1,
    event: { id: "event", occurredAt: 1000, senderUserId: "user", reaction: "heart", target: { type: "message", messageSeq: 1, messageId: "message" } }, snapshot: null };
  let finish!: (delivery: PeerDelivery) => void;
  const committed = new Promise<PeerDelivery>(resolve => { finish = resolve; });
  let began!: () => void;
  const committing = new Promise<void>(resolve => { began = resolve; });
  const broadcastRecipients = vi.fn(() => { throw new Error("released room"); });
  const host = { dispatchPeer: vi.fn(() => { began(); return committed; }), broadcastRecipients } as unknown as HostedRoom;
  let hosted: HostedRoom | undefined = host;
  const send = vi.fn();
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: async () => {},
    verify_conversation: (json: string) => JSON.stringify({ ...JSON.parse(json), role: "command" }),
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const conversation = new ChannelConversation({ context: () => ({ sessionId: "host", state, connected: true }),
    host: () => hosted, send, reply: vi.fn() });
  const address = { roomId: "room", bindingId: "binding", sender: "source", recipient: "host", requestId: "request" };
  try {
    conversation.initialize();
    const received = conversation.receive({ ...address,
      command: { type: "react", nonce: 1, target: record.event!.target, reaction: "heart" } });
    await committing;
    hosted = undefined;
    const reply = { ...address, sender: "host", recipient: "source", record };
    finish({ replies: [reply], broadcast: { ...address, sender: "host", recipient: "source", notice: record } });
    await expect(received).resolves.toBeUndefined();
    expect(broadcastRecipients).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { conversation.close(); }
});

test("transient runtime initialization failures do not poison subsequent retries", async () => {
  const state = conversationState("host", "reader", "binding", "domain");
  const send = vi.fn();
  const initializeRuntime = vi.fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("wasm_init_failed"))
    .mockResolvedValueOnce(undefined);
  const load = vi.spyOn(hosting, "loadRoomHosting")
    .mockRejectedValueOnce(new Error("room_runtime_unavailable"))
    .mockResolvedValue({
      initializeRuntime,
    } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const loaded = vi.fn(), failed = vi.fn();
  const conversation = new ChannelConversation({
    context: () => ({ sessionId: "reader", state, connected: true }),
    host: () => undefined,
    loaded, failed,
    send,
    reply: vi.fn(),
  });
  const next = () => new Promise<unknown>(resolve => { failed.mockImplementationOnce(resolve); });
  try {
    // Attempts that begin during the first load share it. Its failure is reported once and leaves nothing to reuse.
    const first = next();
    conversation.initialize();
    conversation.initialize();
    await expect(first).resolves.toMatchObject({ message: "room_runtime_unavailable" });
    expect(load).toHaveBeenCalledTimes(1);

    // A failure during WASM runtime init also clears the slot so the next attempt can retry.
    const second = next();
    conversation.initialize();
    await expect(second).resolves.toMatchObject({ message: "wasm_init_failed" });
    expect(load).toHaveBeenCalledTimes(2);
    expect(initializeRuntime).toHaveBeenCalledTimes(1);

    // Subsequent initialize retries cleanly and enables conversation sends.
    conversation.initialize();
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
    expect(load).toHaveBeenCalledTimes(3);
    expect(initializeRuntime).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledTimes(2);

    await conversation.send({ type: "history", roomId: "room" }, "request-1");
    expect(send).toHaveBeenCalledOnce();
  } finally { conversation.close(); }
});

test("a throwing loaded callback fails its waiting sends and leaves initialization retryable", async () => {
  const error = new Error("forwarding_budget_init_failed");
  const failed = vi.fn(), send = vi.fn();
  const loaded = vi.fn().mockImplementationOnce(() => { throw error; });
  const runtime = { initializeRuntime: async () => {}, ForwardingBudget: class {} };
  const load = vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue(runtime as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const conversation = new ChannelConversation({
    context: () => ({ sessionId: "reader", state: conversationState("host", "reader", "binding", "domain"), connected: true }),
    host: () => undefined, loaded, failed, send, reply: vi.fn(),
  });
  try {
    conversation.initialize();
    await expect(conversation.send({ type: "history", roomId: "room" }, "first")).rejects.toBe(error);
    expect(failed).toHaveBeenCalledExactlyOnceWith(error);
    expect(send).not.toHaveBeenCalled();
    expect(conversation.forwardingBudget()).toBeUndefined();
    conversation.initialize();
    await conversation.send({ type: "history", roomId: "room" }, "second");
    expect(load).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  } finally { conversation.close(); }
});

test.each(["resolve", "reject"])("a retired download cannot retry or settle a replacement on %s", async outcome => {
  let finish!: () => void, release!: () => void;
  const first = new Promise<void>((resolve, reject) => {
    finish = () => outcome === "resolve" ? resolve() : reject(new Error("retired"));
  });
  const second = new Promise<void>(resolve => { release = resolve; });
  const retry = vi.fn(), failed = vi.fn(), loaded = vi.fn();
  const runtime = { retryRuntimeDownload: retry, initializeRuntime: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second) };
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue(runtime as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const conversation = new ChannelConversation({
    context: () => ({ sessionId: null, state: null, connected: false }),
    host: () => undefined, loaded, failed, send: vi.fn(), reply: vi.fn(),
  });
  try {
    conversation.initialize();
    await vi.waitFor(() => expect(runtime.initializeRuntime).toHaveBeenCalledOnce());
    const old = conversation.retryDownload!;
    conversation.close();
    conversation.initialize();
    await vi.waitFor(() => expect(runtime.initializeRuntime).toHaveBeenCalledTimes(2));
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(loaded).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    old();
    expect(retry).not.toHaveBeenCalled();
    conversation.retryDownload!();
    expect(retry).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
    expect(conversation.retryDownload).toBeUndefined();
  } finally { finish(); release(); conversation.close(); }
});

test("a notice awaiting readers cannot cross sockets with the same session, host and binding", async () => {
  const [writer, author, binding, first, last] = Array.from({ length: 5 }, () => crypto.randomUUID());
  const state = conversationState(writer, author, binding, "domain");
  state.channel.conversationFanout = true;
  const context = { sessionId: writer, state, connected: true, socket: {} as WebSocket };
  const request = { roomId: "room", bindingId: binding, sender: author, recipient: writer, requestId: "post" };
  const address = { ...request, sender: writer, recipient: author };
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const host = { broadcastRecipients: async () => { entered(); await delayed; return [first, last]; },
    dispatchPeer: async () => ({ replies: [{ ...address, record: { type: "confirmed" } }],
      broadcast: { ...address, notice: { type: "live_message", message: { text: "test" } } } }),
  } as unknown as HostedRoom;
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ initializeRuntime: async () => {},
    verify_conversation: (json: string) => JSON.stringify({ ...JSON.parse(json), role: "command" }),
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const send = vi.fn();
  const conversation = new ChannelConversation({ context: () => ({ ...context }), host: () => host, send, reply: vi.fn() });
  conversation.initialize();
  try {
    const post = () => conversation.receive({ ...request, command: { type: "chat" } });
    const pending = post();
    await waiting;
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
    context.connected = false;
    context.socket = {} as WebSocket;
    context.connected = true;
    release();
    await pending;
    expect(send).not.toHaveBeenCalled();
    delete state.channel.conversationFanout;
    await post();
    expect(send.mock.calls.map(([packet]) => packet.recipient)).toEqual([author, first, last]);
    send.mockClear();
    state.channel.conversationFanout = true;
    await post();
    expect(send.mock.calls[1][2]).toEqual([first, last]);
  } finally { conversation.close(); }
});

test("notice capacity reaches the Rust limits for the complete UTF-8 upload and expanded copies", () => {
  const packet = { roomId: "room", bindingId: crypto.randomUUID(), sender: crypto.randomUUID(),
    requestId: "test", recipient: crypto.randomUUID(), notice: { type: "live_message", message: { text: "界" } } };
  const size = (obj: object) => new TextEncoder().encode(JSON.stringify(obj)).byteLength;
  const single = () => size({ type: "conversation", packet });
  const batch = () => size({ type: "conversation_fanout", packet, recipients: [] });
  packet.notice.message.text += "a".repeat(Math.floor(CHANNEL_EVENT_BYTES / 5) - single());
  expect(noticeFanout(packet)).toBe(5);
  packet.notice.message.text += "a".repeat(CONVERSATION_FRAME_BYTES - batch() - 77);
  expect(noticeFanout(packet)).toBe(2);
  packet.notice.message.text += "a";
  expect(noticeFanout(packet)).toBe(1);
});
