import { afterEach, expect, test, vi } from "vitest";
import { NativeRoomHosting } from "../src/client/channel/hosting-api";

const hosting = new NativeRoomHosting("/rooms", {});
afterEach(() => vi.unstubAllGlobals());

test.each([
  [Response.json({ error: "expected_room_backup" }, { status: 400 }), "expected_room_backup"],
  [Response.json({ error: "storage_failed" }, { status: 409 }), "storage_failed"],
  [Response.json({ error: "restore_scratch_limit" }, { status: 413 }), "restore_scratch_limit"],
  [Response.json({ error: "restore_scratch_limit" }, { status: 507 }), "restore_scratch_limit"],
  [Response.json({ error: "room_restored_connection_failed" }, { status: 409 }), "room_restored_connection_failed"],
  [Response.json({ error: "room_restore_acceptance_unconfirmed" }, { status: 409 }), "room_restore_acceptance_unconfirmed"],
  [Response.json({ error: "hosting_unavailable" }, { status: 503 }), "hosting_unavailable"],
  [Response.json({ error: "upstream unavailable" }, { status: 503 }), "room_restore_unconfirmed"],
  [new Response("bad gateway", { status: 502 }), "room_restore_unconfirmed"],
  [new Response("truncated"), "room_restore_unconfirmed"],
  [Response.json({}), "room_restore_unconfirmed"],
] as const)("classifies the restore reply %#", async (reply, expected) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply));
  await expect(hosting.restore(new Blob())).rejects.toThrow(expected);
});

test("reports lost restore reply without repeating the upload", async () => {
  const fetch = vi.fn().mockRejectedValue(new TypeError("network"));
  vi.stubGlobal("fetch", fetch);
  await expect(hosting.restore(new Blob())).rejects.toThrow("room_restore_unconfirmed");
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("the hosting description includes rooms whose saved installation the Domain superseded", async () => {
  const description = {
    sessionId: crypto.randomUUID(), roomIds: [],
    unavailable: [{ roomId: "first", reason: "installation_mismatch" }],
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(description)));
  await expect(hosting.describe()).resolves.toEqual(description);
});

test("an unfamiliar failure reason still identifies the stored room", async () => {
  const sessionId = crypto.randomUUID();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
    sessionId,
    roomIds: ["open-room"],
    unavailable: [
      { roomId: "first", reason: "installation_mismatch" },
      { roomId: "second", reason: "future_reason" },
    ],
  })));
  await expect(hosting.describe()).resolves.toEqual({
    sessionId,
    roomIds: ["open-room"],
    unavailable: [{ roomId: "first", reason: "installation_mismatch" }, { roomId: "second", reason: undefined }],
  });

  for (const reason of [42, ""]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      sessionId,
      roomIds: [],
      unavailable: [{ roomId: "bad", reason }],
    })));
    await expect(hosting.describe()).rejects.toThrow();
  }
});
