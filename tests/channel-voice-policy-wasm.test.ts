import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import init, { create_room_policy } from "../prototype/channel-browser/pkg/piik_channel_browser.js";
import { createRoomCommand, roomSummarySchema } from "../src/client/channel/protocol";
import { MAX_AUDIO_SEND_BITRATE, MIN_AUDIO_BITRATE } from "../src/shared/core-limits";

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

test("the room voice wire schema matches Core's creation default and send range", async () => {
  await init({ module_or_path: await readFile("prototype/channel-browser/pkg/piik_channel_browser_bg.wasm") });
  const settings = { id: "room", creatorId: crypto.randomUUID(), name: "Room", icon: "couch", access: "public", hidden: false };
  const schema = roomSummarySchema.shape.voiceBitrate;

  const create = (voiceBitrate?: number) => {
    const policy = create_room_policy(JSON.stringify({ ...settings, voiceBitrate }));
    return JSON.parse(policy).voiceBitrate;
  };
  expect(schema.safeParse(undefined).success).toBe(false);
  const created = createRoomCommand({ name: "Room", icon: "couch", access: "public", hidden: false }, settings.creatorId, true);
  const defaults = JSON.parse(create_room_policy(JSON.stringify(settings)));
  expect(created.room.voiceBitrate).toBe(defaults.voiceBitrate);
  expect(created.room.relayCapacity).toBe(defaults.relayCapacity);
  for (const field of ["voiceBitrate", "relayCapacity"]) {
    expect(roomSummarySchema.safeParse({ ...created.room, [field]: undefined }).success).toBe(false);
  }
  for (const bitrate of [MIN_AUDIO_BITRATE, MAX_AUDIO_SEND_BITRATE]) {
    expect(schema.parse(bitrate)).toBe(create(bitrate));
  }
  for (const bitrate of [MIN_AUDIO_BITRATE - 1, MAX_AUDIO_SEND_BITRATE + 1]) {
    expect(schema.safeParse(bitrate).success).toBe(false);
    expect(() => create(bitrate)).toThrow("invalid_room_policy");
  }
});
