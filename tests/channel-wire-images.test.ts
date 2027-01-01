import { transitPolicy } from "./fixtures/room-host-input";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import * as coreLimits from "../src/shared/core-limits";
import { CHANNEL_EVENT_BYTES } from "../src/shared/core-limits";
import { REACTION_IDS } from "../src/shared/room-interactions";
import { ChannelEventDecoder, encodeChannelCommand, eventSchema, attachmentSchema, HISTORY_INLINE_IMAGE_INFO, HISTORY_INLINE_IMAGES, messageSchema, sharableWatchURL, signalSchema, snapshotSchema, watchSourceSchema } from "../src/client/channel/protocol";
import { roomSessionViewing } from "../src/client/channel/presentation";

const picture = "data:image/png;base64,YWJj";
const version = "a".repeat(64);
const snapshot = () => ({
  channel: { id: "domain", name: "Friends", icon: picture, ownerId: null, roomCreationPolicy: "ordinary", askUnnamedMemberName: false, hostingMode: "lightweight", historyWindow: 1000, userCount: 1, rooms: [{
    id: "room", name: "Room", icon: "couch", picture: picture as string | null, creatorId: "user", access: "public", hidden: false,
    hasPassword: false, voiceBitrate: 64000, relayCapacity: 2, can: ["read"], participantSessionIds: [], lastMessageSeq: 0, fileActivity: [],
    available: true, reading: true, capabilities: { attachments: true },
  }] },
  users: [{ id: "user", name: "Friend", version }], sessions: [], publications: [], voice: [],
  subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
});
const welcome = (state = snapshot()) => ({ type: "welcome", ...PRODUCT_VERSION, credential: "credential", sessionId: "endpoint",
  selfProfile: { id: "user", name: "Friend", avatar: picture, version }, state });
const omitted = (state = snapshot()) => {
  const { icon, rooms, ...channel } = state.channel;
  return { type: "state", state: { ...state,
    channel: { ...channel, rooms: rooms.map(({ picture, ...room }) => room) },
  } };
};
const decode = (decoder: ChannelEventDecoder, event: unknown) => {
  const text = JSON.stringify(event);
  return decoder.decode(JSON.parse(text), new TextEncoder().encode(text).byteLength);
};

it("retains an unfamiliar original type in a file plan and rejects malformed names", () => {
  const attachment = { id: crypto.randomUUID(), name: "sample.bin", size: 3, mediaType: "image/x-piik-test", sha256: "a".repeat(64) };
  const files = [{ roomId: "room", messageSeq: 1, attachment, authorId: crypto.randomUUID(),
    sourceId: null, upstream: null, downstream: [], receiving: false }];
  const event = { type: "state", state: { ...snapshot(), files } };
  expect(decode(new ChannelEventDecoder(), event)).toMatchObject({ state: { files } });
  attachment.mediaType = "image/";
  expect(() => decode(new ChannelEventDecoder(), event)).toThrow();
});

it("rejects malformed or missing audience readiness and waiting reasons while keeping unfamiliar keys", () => {
  const valid = { id: "screen", roomId: "room", sessionId: "host", userId: "user", kind: "screen", paused: false,
    source: { kind: "screen", name: null }, title: null, audience: [{ sessionId: "endpoint", state: "future_state", waitingReason: "future_reason" }] };
  expect(decode(new ChannelEventDecoder(), { type: "state", state: { ...snapshot(), publications: [valid] } }))
    .toMatchObject({ state: { publications: [{ audience: [{ sessionId: "endpoint", state: "future_state", waitingReason: "future_reason" }] }] } });
  for (const state of [7, undefined, "", "not a wire key", "a".repeat(65)]) {
    const publication = { ...valid, audience: [{ sessionId: "endpoint", state }] };
    expect(() => decode(new ChannelEventDecoder(), { type: "state", state: { ...snapshot(), publications: [publication] } })).toThrow();
  }
  for (const waitingReason of [7, "", "not a wire key", "a".repeat(65)]) {
    const publication = { ...valid, audience: [{ sessionId: "endpoint", state: "preparing", waitingReason }] };
    expect(() => decode(new ChannelEventDecoder(), { type: "state", state: { ...snapshot(), publications: [publication] } })).toThrow();
  }
});

it("bounds outgoing conversation frames by their UTF-8 size", () => {
  const packet = { roomId: "room", bindingId: "binding", sender: "reader", recipient: "writer", requestId: "send",
    command: { type: "chat", text: "\u754c".repeat(Math.ceil(coreLimits.CONVERSATION_FRAME_BYTES / 3)) } };
  expect(() => encodeChannelCommand({ type: "conversation", packet })).toThrow("control_frame_too_large");
});

it("rejects a full observation exceeding the Domain frame before sending", () => {
  const id = crypto.randomUUID();
  const command = { type: "observe_files" as const, roomId: "room", observationId: id, requestId: id, keys: Array<[number, string]>(100_000).fill([1, id]) };
  expect(() => encodeChannelCommand(command)).toThrow("control_frame_too_large");
});

it("decodes a wire specimen for every declared Domain event kind", async () => {
  const host = crypto.randomUUID(), participant = crypto.randomUUID(), bindingId = crypto.randomUUID(), requestId = crypto.randomUUID();
  const packet = {
    roomId: "room", bindingId, sender: host, recipient: participant, requestId,
    record: { type: "history_cleared", throughSeq: 1 },
  };
  const fixtures = [
    welcome(),
    { type: "reply", requestId, roomId: "room", result: { type: "done" } },
    { type: "conversation", packet },
    { type: "state", state: snapshot() },
    { type: "input_state", registrations: [{
      publicationId: crypto.randomUUID(), controllerSessionId: participant, flowId: crypto.randomUUID(), secret: Array(32).fill(9),
    }] },
    { type: "host_bound", roomId: "room", bindingId },
    { type: "host_input", roomId: "room", input: {
      hostingMode: "lightweight", transitPolicy, channelOwnerId: crypto.randomUUID(), now: 1000, bindingId,
      hostSessionId: host, revision: 1, endpoints: {}, serviceEndpoint: null, action: { type: "sync" },
    } },
    { type: "signal", pairId: crypto.randomUUID(), payload: { resync: true } },
    { type: "error", roomId: "room", code: "storage_failed" },
  ];

  const decodedKinds = fixtures.map(fixture => {
    const event = decode(new ChannelEventDecoder(), fixture);
    expect(event?.type, fixture.type).toBe(fixture.type);
    return event?.type;
  });
  expect(decodedKinds.sort()).toEqual(eventSchema.options.map(option => option.shape.type.value).sort());
});

it("matches the compiled Core for every limit the page reads before WASM initialization", async () => {
  const core = await import("../crates/browser/pkg/piik_browser.js");
  await core.default({ module_or_path: await readFile("crates/browser/pkg/piik_browser_bg.wasm") });
  expect({
    ...PRODUCT_VERSION,
    ...coreLimits,
    INTERACTION_REACTIONS: [...REACTION_IDS],
    HISTORY_INLINE_IMAGES,
    HISTORY_INLINE_IMAGE_INFO,
  }).toEqual({
    ...JSON.parse(core.channel_wire_limits()),
    CONTROL_FRAME_BYTES: core.data_frame_bytes(false),
    BULK_FRAME_BYTES: core.data_frame_bytes(true),
    CONTROL_QUEUE_FRAMES: core.control_queue_frames(false),
    CANCEL_QUEUE_FRAMES: core.control_queue_frames(true),
    RANGE_BYTES: core.range_bytes(),
    READ_WINDOW: core.read_window(),
    WATCH_MEDIA_FRAGMENT_BYTES: core.watch_media_fragment_bytes(),
    WATCH_MEDIA_MANIFEST_BYTES: core.watch_media_manifest_bytes(),
  });
});

it("isolates future forwarding tasks and picture handshakes without masking broken known tasks", () => {
  const decoder = new ChannelEventDecoder(), flowId = crypto.randomUUID(), exchangeId = crypto.randomUUID();
  const file = ["room", { kind: "file", messageSeq: 1, attachmentId: crypto.randomUUID(), sourceId: crypto.randomUUID() }, flowId];
  const linked = (checking: object, kind: string) => decode(decoder, {
    type: "state", state: { ...snapshot(),
      linkedForwarding: { appSessionId: flowId, limitSeq: 1, limit: null, wake: {}, admitted: [], screen: { granted: [flowId], checking } },
      linkedOutputs: { bytes: [file, ["room", { kind }, flowId]] } },
  });
  expect(linked({ role: "future" }, "new_target")).toMatchObject({ state: {
    linkedForwarding: { screen: { granted: [flowId], checking: null } }, linkedOutputs: { bytes: [file] },
  } });
  expect(() => linked({ role: "candidate" }, "new_target")).toThrow();
  expect(() => linked({ role: "future" }, "watch")).toThrow();
  expect(decode(decoder, { type: "signal", pairId: "pair", payload: {
    picture: { state: "future", flowId, streamId: "next", exchangeId }, exchangeId, description: { type: "offer", sdp: "opaque" },
  } })).toMatchObject({ payload: null });
  expect(decode(decoder, { type: "state", state: snapshot() })).toHaveProperty("state.channel.id", "domain");
});

it("WASM reports unknown host input before its first projection and completes the following sync", async () => {
  const core = await import("../crates/browser/pkg/piik_browser.js");
  await core.default({ module_or_path: await readFile("crates/browser/pkg/piik_browser_bg.wasm") });
  const creatorId = crypto.randomUUID(), hostSessionId = crypto.randomUUID(), bindingId = crypto.randomUUID();
  const policy = core.create_room_policy(JSON.stringify({ id: "room", name: "Room", icon: "couch", creatorId, access: "public", hidden: false }));
  const host = new core.RoomHost(policy);
  try {
    const input = { hostingMode: "lightweight", channelOwnerId: creatorId, now: 1000, bindingId, hostSessionId, endpoints: {} };
    const sync = { ...input, revision: 1, action: { type: "sync" } };
    expect(() => host.dispatch(JSON.stringify(sync))).toThrow("invalid_request");
    expect(() => host.dispatch(JSON.stringify({ ...sync, transitPolicy: { screen: "off", voice: "off" } }))).toThrow("invalid_request");
    const dispatch = (action: object, revision: number) => JSON.parse(host.dispatch(JSON.stringify({
      ...input, transitPolicy, revision, action,
    })));
    expect(dispatch({ type: "future_action" }, 1))
      .toEqual({ type: "host_unsupported", roomId: "room", bindingId, revision: 1 });
    expect(dispatch({ type: "command", context: { connection: crypto.randomUUID(), sessionId: hostSessionId, now: 1000 },
      command: { type: "report_watch_viewing", roomId: "room", id: crypto.randomUUID(), mode: "peer", state: "future" } }, 2))
      .toEqual({ type: "host_unsupported", roomId: "room", bindingId, revision: 2 });
    dispatch({ type: "sync" }, 3);
    expect(JSON.parse(host.finish(undefined))).toMatchObject({ bindingId, revision: 3, projection: { summary: { id: "room" } } });
  } finally { host.free(); }
});

it("accepts the current site session list beyond 256 endpoints", () => {
  const state = { ...snapshot(), sessions: Array.from({ length: 257 }, (_, index) => ({
    id: `endpoint-${index}`, userId: `user-${index}`, online: true, ...PRODUCT_VERSION,
  })) };
  expect(() => decode(new ChannelEventDecoder(), { ...welcome(), state })).not.toThrow();
});

it("accepts the rooms that the site returns in its directory and its management lists", () => {
  const state = snapshot(), room = state.channel.rooms[0]!;
  state.channel.rooms = Array.from({ length: 65 }, (_, index) => ({ ...room, id: `room-${index}` }));
  const channel = { ...state.channel, managedRoomIds: state.channel.rooms.map(r => r.id),
    removableRooms: state.channel.rooms.map(({ id, name, icon }) => ({ id, name, icon })) };
  expect(() => decode(new ChannelEventDecoder(), welcome({ ...state, channel }))).not.toThrow();
});

it("ignores extra members in watch state while validating known values", () => {
  const next = { displayLabel: "Evening" };
  const source = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "hls" };
  const activity = {
    id: "watch", roomId: "room", userId: "user", sessionId: "endpoint",
    predecessor: { kind: "screen", id: "screen" },
    source: { kind: "media", url: "https://video.test/watch" },
    playback: { timeline: "media", position: 0, paused: true, rate: 1, anchorTime: 0 },
    viewers: [], byteSource: source,
  };
  const subscription = { id: activity.id, mode: "peer" };
  const plan = { roomId: "room", activityId: crypto.randomUUID(), source, upstream: null, downstream: [], receiving: false };
  const read = (watch: unknown, binding: unknown = subscription, bytes: unknown = plan) => decode(new ChannelEventDecoder(), {
    type: "state", state: { ...snapshot(), watchActivities: [watch], watchSubscriptions: [binding], watchBytes: [bytes] },
  });
  const event = read({ ...activity, ...next, predecessor: { ...activity.predecessor, ...next },
    source: { ...activity.source, ...next }, byteSource: { ...source, ...next } },
  { ...subscription, ...next }, { ...plan, ...next, source: { ...source, ...next } });
  expect(event).toHaveProperty("state.watchActivities", [activity]);
  expect(event).toHaveProperty("state.watchSubscriptions", [subscription]);
  expect(event).toHaveProperty("state.watchBytes", [plan]);
  expect(read({ ...activity, playback: { ...activity.playback, rate: coreLimits.MAX_WATCH_RATE + 1 } }))
    .toHaveProperty("state.watchActivities.0.playback.rate", coreLimits.MAX_WATCH_RATE + 1);
  expect(() => read({ ...activity, playback: { ...activity.playback, rate: "fast" } })).toThrow();
  expect(() => read({ ...activity, source: { ...activity.source, kind: "playlist" } })).toThrow();
  expect(read({ ...activity, predecessor: { ...activity.predecessor, kind: "playlist" } }))
    .not.toHaveProperty("state.watchActivities.0.predecessor");
  expect(() => read({ ...activity, predecessor: { kind: "screen" } })).toThrow();
  expect(() => read({ ...activity, predecessor: { kind: 0, id: "screen" } })).toThrow();
  expect(() => read(activity, { ...subscription, mode: "automatic" })).toThrow();
  expect(() => read(activity, subscription, { ...plan, source: { ...source, format: "playlist" } })).toThrow();
  expect(() => read(activity, subscription, { ...plan, receiving: "yes" })).toThrow();
  const unfamiliarViewer = { ...activity, viewers: [{ sessionId: "viewer", state: "buffering_ahead" }] };
  const decodedViewer = read(unfamiliarViewer);
  expect(decodedViewer).toHaveProperty("state.watchActivities.0.viewers", [{ sessionId: "viewer", state: "buffering_ahead" }]);
  if (decodedViewer?.type !== "state") throw new Error("Unexpected event");
  expect(roomSessionViewing([], decodedViewer.state.watchActivities, [], { sessionId: "viewer", watchPlayers: new Map() })).toBe("joined");
  for (const state of [7, undefined, "", "not a wire key", "a".repeat(65)]) {
    expect(() => read({ ...activity, viewers: [{ sessionId: "viewer", state }] })).toThrow();
  }
});

it("only a reply can carry a result, with a validated request ID and known payload", () => {
  const decoder = new ChannelEventDecoder();
  const reply = { type: "reply", requestId: "request", roomId: "room" };
  expect(decode(decoder, { type: "future_notification", requestId: "request" })).toBeUndefined();
  expect(decode(decoder, { ...reply, result: { type: "future_result" } }))
    .toEqual({ ...reply, result: { type: "unknown_outcome" } });
  expect(decode(decoder, { type: "error", requestId: "request", code: "storage_failed" }))
    .toEqual({ type: "error", code: "storage_failed" });
  expect(() => decode(decoder, { ...reply, requestId: "", result: { type: "done" } })).toThrow();
  expect(() => decode(decoder, { ...reply, result: { type: "watch_ready" } })).toThrow();
  expect(() => decode(decoder, { ...reply, result: { type: "topology", topology: { address: "private" } } })).toThrow();
});

it("reads a room's offline reason as an open set", () => {
  const state = snapshot();
  const rooms = [{ ...state.channel.rooms[0], available: false, offlineReason: "future_reason" }];
  const event = decode(new ChannelEventDecoder(), { type: "state", state: { ...state, channel: { ...state.channel, rooms } } });
  if (event?.type !== "state") throw new Error("Unexpected event");
  expect(event.state.channel.rooms[0].offlineReason).toBe("future_reason");
});

describe("physical socket state patches", () => {
  const patch = (...operations: unknown[]) => ({ type: "state_patch", patch: operations });
  const stateOf = (event: ReturnType<ChannelEventDecoder["decode"]>) => {
    if (event?.type !== "welcome" && event?.type !== "state") throw new Error("Unexpected event");
    return event.state;
  };

  it("rebuilds each state from the one the server sent, including the pictures this page leaves out", () => {
    const decoder = new ChannelEventDecoder(), state = snapshot();
    state.channel.rooms[0].reading = false;
    expect(stateOf(decode(decoder, welcome(state))).channel.rooms[0]).not.toHaveProperty("picture");
    const reading = stateOf(decode(decoder, patch({ op: "replace", path: "/channel/rooms/0/reading", value: true })));
    expect(reading.channel.rooms[0]).toMatchObject({ reading: true, picture });
    const other = "data:image/png;base64,ZGVm";
    const next = stateOf(decode(decoder, patch(
      { op: "replace", path: "/channel/rooms/0/picture", value: other },
      { op: "add", path: "/users/-", value: { id: "second", name: "Second", version } },
    )));
    expect(next.channel.rooms[0].picture).toBe(other);
    expect(next.users.map(user => user.id)).toEqual(["user", "second"]);
  });

  it("takes an absent room picture as removed rather than unchanged", () => {
    const decoder = new ChannelEventDecoder();
    decode(decoder, welcome());
    const state = stateOf(decode(decoder, patch({ op: "remove", path: "/channel/rooms/0/picture" })));
    expect(state.channel.rooms[0]).not.toHaveProperty("picture");
  });

  it("starts over at a replaced root, which may name another site", () => {
    const decoder = new ChannelEventDecoder(), other = snapshot();
    decode(decoder, welcome());
    other.channel.id = "other"; other.channel.icon = "star"; delete (other.channel.rooms[0] as { picture?: string | null }).picture;
    const state = stateOf(decode(decoder, patch({ op: "replace", path: "", value: other })));
    expect(state.channel).toMatchObject({ id: "other", icon: "star" });
    expect(state.channel.rooms[0]).not.toHaveProperty("picture");
  });

  it("refuses a patch with no base, a failed patch and a state the patch breaks", () => {
    const decoder = new ChannelEventDecoder();
    expect(() => decode(decoder, patch())).toThrow(/without a base/);
    decode(decoder, welcome());
    expect(() => decode(decoder, patch({ op: "remove", path: "/channel/missing" }))).toThrow("missing_patch_target");
    expect(() => decode(decoder, patch({ op: "replace", path: "", value: [] }))).toThrow(/Invalid channel state patch/);
    expect(() => decode(decoder, patch({ op: "replace", path: "/channel/id", value: 5 }))).toThrow();
    decode(decoder, { type: "state", state: snapshot() });
    expect(() => decode(decoder, patch())).toThrow(/without a base/);
  });

  it("keeps members this page does not know, so the next patch still finds them", () => {
    const decoder = new ChannelEventDecoder();
    decode(decoder, welcome({ ...snapshot(), future: { parts: [1] } } as ReturnType<typeof snapshot>));
    expect(() => decode(decoder, patch({ op: "add", path: "/future/parts/-", value: 2 }))).not.toThrow();
    expect(() => decode(decoder, patch({ op: "remove", path: "/future/parts/1" }))).not.toThrow();
  });

  it("bounds the rebuilt state like an expanded frame", () => {
    const decoder = new ChannelEventDecoder();
    decode(decoder, welcome());
    const large = patch({ op: "add", path: "/future", value: "x".repeat(CHANNEL_EVENT_BYTES) });
    expect(() => decoder.decode(large, 64)).toThrow(/Expanded/);
  });
});

describe("physical socket site and room pictures", () => {
  it("hydrates omissions and retains every other state's authoritative fields", () => {
    const decoder = new ChannelEventDecoder();
    decode(decoder, welcome());
    const wire = omitted(); wire.state.users[0].name = "Renamed";
    const event = decode(decoder, wire);
    expect(event?.type).toBe("state");
    if (event?.type !== "state") throw new Error("Unexpected event");
    expect(event.state.users[0]).toEqual({ id: "user", name: "Renamed", version });
    expect(event.state.channel.icon).toBe(picture);
    expect(event.state.channel.rooms[0]).toMatchObject({ icon: "couch", picture });
    const cleared = snapshot(); cleared.channel.icon = "star"; cleared.channel.rooms[0].icon = "star"; cleared.channel.rooms[0].picture = null;
    decode(decoder, { type: "state", state: cleared });
    const inherited = decode(decoder, omitted());
    expect(inherited).toMatchObject({ state: { channel: { icon: "star", rooms: [{ icon: "couch" }] } } });
    expect(inherited).not.toHaveProperty("state.channel.rooms[0].picture");
  });

  it("does not inherit from an unknown room, a different domain or a retired room", () => {
    const decoder = new ChannelEventDecoder(); decode(decoder, welcome());
    const unknown = omitted(); unknown.state.channel.rooms[0].id = "new-room";
    expect(decode(decoder, unknown)).not.toHaveProperty("state.channel.rooms[0].picture");
    decode(decoder, welcome());
    const domain = omitted(); domain.state.channel.id = "new-domain";
    expect(() => decode(decoder, domain)).toThrow(); // Site icon has no prior value in the new domain.
    const retired = snapshot(); retired.users = []; retired.channel.rooms = [];
    decode(decoder, { type: "state", state: retired });
    expect(decode(decoder, omitted())).not.toHaveProperty("state.channel.rooms[0].picture");
  });

  it.each(["can", "available", "reading"] as const)("drops room pictures when %s is withdrawn", flag => {
    const decoder = new ChannelEventDecoder(); decode(decoder, welcome());
    const unavailable = snapshot();
    if (flag === "can") unavailable.channel.rooms[0].can = []; else unavailable.channel.rooms[0][flag] = false;
    expect(decode(decoder, { type: "state", state: unavailable })).not.toHaveProperty("state.channel.rooms[0].picture");
    const restored = decode(decoder, omitted());
    if (restored?.type !== "state") throw new Error("Unexpected event");
    expect(restored.state.channel.rooms[0].picture).toBeUndefined();
    expect(decode(decoder, { type: "state", state: snapshot() })).toMatchObject({ state: { channel: { rooms: [{ picture }] } } });
  });

  it("requires a full site icon in Welcome, uses the new snapshot's pictures and isolates sockets", () => {
    const decoder = new ChannelEventDecoder(); decode(decoder, welcome());
    expect(() => decode(new ChannelEventDecoder(), omitted())).toThrow();
    expect(() => decode(decoder, { ...welcome(), state: omitted().state })).toThrow();
    expect(() => decode(decoder, omitted())).not.toThrow();
    const renewed = snapshot(); renewed.channel.rooms[0].icon = "star"; renewed.channel.rooms[0].picture = null;
    decode(decoder, welcome(renewed));
    const wire = omitted(renewed);
    const event = decode(decoder, wire);
    expect(event).toMatchObject({ state: { channel: { rooms: [{ icon: "star" }] } } });
    expect(event).not.toHaveProperty("state.channel.rooms[0].picture");
  });

  it("keeps the previous cache when another field fails validation", () => {
    const decoder = new ChannelEventDecoder(); decode(decoder, welcome());
    const invalid = snapshot(); invalid.channel.icon = "data:image/png;base64,ZGVm"; Object.assign(invalid.users[0], { name: 41 });
    expect(() => decode(decoder, { type: "state", state: invalid })).toThrow();
    decode(decoder, { type: "reply", requestId: "request", result: { type: "done" } });
    expect(decode(decoder, omitted())).toMatchObject({ state: { channel: { icon: picture } } });
  });

  it("reads full profiles independently of snapshot picture inheritance", () => {
    const decoder = new ChannelEventDecoder(); decode(decoder, welcome());
    const profile = { id: "offline-user", name: "Offline friend", avatar: picture as string | null, version };
    const page = { type: "reply", requestId: "profiles", result: { type: "profiles", profiles: [profile], total: 1, nextCursor: null } };
    expect(decode(decoder, page)).toEqual(page);
    profile.avatar = null;
    expect(decode(decoder, page)).toMatchObject({ result: { profiles: [{ avatar: null }] } });
    const { avatar, ...missing } = profile;
    expect(() => decode(decoder, { ...page, result: { ...page.result, profiles: [missing] } })).toThrow();
    expect(decode(decoder, omitted())).toMatchObject({ state: { channel: { icon: picture } } });
  });

  it("bounds both raw and expanded frames", () => {
    const decoder = new ChannelEventDecoder(); decode(decoder, welcome());
    expect(() => decoder.decode({ type: "reply", requestId: "request", result: { type: "done" } }, CHANNEL_EVENT_BYTES + 1)).toThrow();
    const { state } = omitted();
    const wire = { type: "state", state: { ...state, channel: { ...state.channel, icon: "star" } } };
    expect(() => decoder.decode(wire, CHANNEL_EVENT_BYTES - 1)).toThrow();
  });
});

// The owner of a fact checks it when it is written. A page that reads it later keeps types and
// required members, so a later release can raise an owner's limit without losing this reader.
it("reads what an owner stored beyond today's limits, and still refuses a wrong type", () => {
  const supplementary = "\u{1F642}";
  const attachment = { id: crypto.randomUUID(), size: 3, mediaType: "application/octet-stream", sha256: "a".repeat(64) };
  expect(attachmentSchema.safeParse({ ...attachment, name: supplementary.repeat(coreLimits.MAX_ATTACHMENT_NAME_CODE_POINTS + 1) }).success).toBe(true);
  expect(attachmentSchema.safeParse({ ...attachment, name: "" }).success).toBe(false);

  const message = { id: "message", userId: "user", time: 0, seq: 1, attachments: [{ ...attachment, name: "sample.bin" }] };
  expect(messageSchema.safeParse({ ...message, text: "a".repeat(coreLimits.MAX_MESSAGE_CODE_POINTS + 1) }).success).toBe(true);
  expect(messageSchema.safeParse({ ...message, text: 1 }).success).toBe(false);

  const state = snapshot(), room = state.channel.rooms[0];
  state.channel.name = "n".repeat(coreLimits.MAX_NAME_UNITS + 1);
  state.users[0].name = "u".repeat(coreLimits.MAX_USER_NAME_UNITS + 1);
  Object.assign(room, { name: state.channel.name, relayCapacity: coreLimits.U32_MAX,
    voiceBitrate: coreLimits.MAX_AUDIO_SEND_BITRATE + 1 });
  const screen = { id: "share", roomId: room.id, sessionId: "endpoint", userId: "user", kind: "screen",
    paused: false, audience: [], directLimit: 0, source: { kind: "screen", name: room.name }, title: room.name };
  expect(snapshotSchema.parse({ ...state, publications: [screen] }).publications[0]).toEqual(screen);
  expect(snapshotSchema.safeParse({ ...state, channel: { ...state.channel, rooms: [{ ...room, relayCapacity: coreLimits.U32_MAX + 1 }] } }).success).toBe(false);
  for (const relayCapacity of [0, null]) {
    const reserved = { ...room, voiceBitrate: 1, relayCapacity };
    expect(snapshotSchema.parse({ ...state, channel: { ...state.channel, rooms: [reserved] } }))
      .toMatchObject({ channel: { rooms: [{ voiceBitrate: 1, relayCapacity }] } });
    expect(decode(new ChannelEventDecoder(), { type: "reply", requestId: "create", result: { type: "room_created", room: reserved } }))
      .toHaveProperty("result.room.relayCapacity", relayCapacity);
  }
  expect(snapshotSchema.safeParse({ ...state, channel: { ...state.channel, rooms: [{ ...room, relayCapacity: "many" }] } }).success).toBe(false);
});

it("preserves carrier supply declarations alongside ordinary tracks", () => {
  const pairId = crypto.randomUUID(), exchangeId = crypto.randomUUID(), flowId = crypto.randomUUID();
  const ordinary = { flowId, streamId: "ordinary" };
  const description = { type: "offer", sdp: "v=0\r\na=inactive\r\n" };
  const payload = { exchangeId, description };
  for (const family of ["av1", "h265", "vp9", "av2"]) {
    const tracks = [ordinary, { flowId, streamId: "supply", family }];
    expect(decode(new ChannelEventDecoder(), { type: "signal", pairId, payload: { ...payload, tracks } }))
      .toHaveProperty("payload.tracks", tracks);
  }
  for (const family of ["", "bad key", "a".repeat(coreLimits.MAX_SHORT_KEY_BYTES + 1), 42]) {
    expect(signalSchema.safeParse({ ...payload, tracks: [{ ...ordinary, family }] }).success).toBe(false);
  }
});

it("bounds a received signal by its event and not by its parts", () => {
  const description = (sdp: string) => ({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp } });
  const candidate = (value: string) => ({ candidate: { candidate: value } });
  expect(signalSchema.safeParse(description("a".repeat(150_001))).success).toBe(true);
  expect(signalSchema.safeParse(candidate("a".repeat(4_097))).success).toBe(true);
  expect(signalSchema.safeParse({ description: { type: "offer", sdp: "v=0" } }).success).toBe(false);
});

it("says before it asks that an address is longer than a room's writer takes, and reads one that was stored", () => {
  const long = `https://media.test/v.mp4?token=${"a".repeat(coreLimits.MAX_WATCH_URL_BYTES)}`;
  expect(sharableWatchURL("https://media.test/v.mp4")).toBe(true);
  expect(sharableWatchURL(long)).toBe(false);
  expect(watchSourceSchema.safeParse({ kind: "media", url: long }).success).toBe(true);
  expect(watchSourceSchema.safeParse({ kind: "media", url: "https://user:secret@media.test/v.mp4" }).success).toBe(false);
  expect(watchSourceSchema.safeParse({ kind: "media", url: "file:///c:/v.mp4" }).success).toBe(false);
});
