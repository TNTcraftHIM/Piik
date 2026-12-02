import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import init, { create_room_policy } from "../prototype/channel-browser/pkg/piik_channel_browser.js";
import { createRoomCommand, roomSummarySchema } from "../src/client/channel/protocol";
import { DEFAULT_RELAY_CAPACITY, DEFAULT_ROOM_VOICE_BITRATE, MAX_AUDIO_SEND_BITRATE, MIN_AUDIO_BITRATE } from "../src/shared/core-limits";

test("restored room summaries accept the same opaque room IDs as Core", async () => {
  await init({ module_or_path: await readFile("prototype/channel-browser/pkg/piik_channel_browser_bg.wasm") });
  const room = { creatorId: crypto.randomUUID(), name: "Room", icon: "couch", access: "public", hidden: false, hasPassword: false };
  for (const id of ["a".repeat(128), "é".repeat(64), "🎥".repeat(32)]) {
    const policy = JSON.parse(create_room_policy(JSON.stringify({ ...room, id })));
    expect(policy.id).toBe(id);
    expect(roomSummarySchema.parse({ ...policy, hasPassword: false }).id).toBe(id);
  }
  for (const id of ["", "a".repeat(129), "é".repeat(65), "\uD800"]) {
    expect(() => create_room_policy(JSON.stringify({ ...room, id }))).toThrow();
    expect(roomSummarySchema.safeParse({ ...room, id }).success).toBe(false);
  }
});

test("room summaries read u32 voice bitrates while Core enforces the creation range", async () => {
  await init({ module_or_path: await readFile("prototype/channel-browser/pkg/piik_channel_browser_bg.wasm") });
  const settings = { id: "room", creatorId: crypto.randomUUID(), name: "Room", icon: "couch", access: "public", hidden: false };
  const schema = roomSummarySchema.shape.voiceBitrate;

  const create = (voiceBitrate?: number) => {
    const policy = create_room_policy(JSON.stringify({ ...settings, voiceBitrate }));
    return JSON.parse(policy).voiceBitrate;
  };
  expect(schema.safeParse(undefined).success).toBe(false);
  const created = createRoomCommand({ name: "Room", icon: "couch", access: "public", hidden: false }, true);
  const defaults = JSON.parse(create_room_policy(JSON.stringify(settings)));
  expect(created.room).toEqual({ name: "Room", icon: "couch", access: "public", hidden: false });
  expect(defaults.voiceBitrate).toBe(DEFAULT_ROOM_VOICE_BITRATE);
  expect(defaults.relayCapacity).toBe(DEFAULT_RELAY_CAPACITY);
  for (const field of ["voiceBitrate", "relayCapacity"]) {
    expect(roomSummarySchema.safeParse({ ...defaults, hasPassword: false, [field]: undefined }).success).toBe(false);
  }
  for (const bitrate of [MIN_AUDIO_BITRATE, MAX_AUDIO_SEND_BITRATE]) {
    expect(schema.parse(bitrate)).toBe(create(bitrate));
  }
  for (const bitrate of [MIN_AUDIO_BITRATE - 1, MAX_AUDIO_SEND_BITRATE + 1]) {
    expect(schema.parse(bitrate)).toBe(bitrate);
    expect(() => create(bitrate)).toThrow("invalid_audio_bitrate");
  }
});

test("lightweight creation shares password presence while writer settings remain local", async () => {
  await init({ module_or_path: await readFile("prototype/channel-browser/pkg/piik_channel_browser_bg.wasm") });
  const settings = { name: "Room", icon: "couch", access: "private" as const, hidden: true,
    password: "local-only", picture: "data:image/png;base64,AAAA", allowServiceRelay: false, voiceBitrate: 96_000, relayCapacity: 24 };
  const room = { name: settings.name, icon: settings.icon, access: settings.access, hidden: settings.hidden,
    voiceBitrate: settings.voiceBitrate, relayCapacity: settings.relayCapacity };
  const policy = JSON.parse(create_room_policy(JSON.stringify({ ...room, password: settings.password, id: "room", creatorId: crypto.randomUUID() })));
  expect(policy.relayCapacity).toBe(24);
  expect(createRoomCommand(settings, false)).toEqual({ type: "create_room", room, hasPassword: true });
  expect(createRoomCommand(settings, true)).toEqual({ type: "create_room", room,
    password: settings.password, picture: settings.picture, allowServiceRelay: false });
});
