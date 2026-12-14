import { expect, test, vi } from "vitest";
import { roomHash } from "../src/client/channel/navigation";
import { normalizeRoomInviteCode, roomInviteCode } from "../src/client/channel/room-invite-code";

test("room codes use the first 60 digest bits and accept the displayed grouping", async () => {
  expect(await roomInviteCode("room", "https://site.test/#room=room&invite=key")).toBe("B2CZ-31BP-CPXW");
  expect(normalizeRoomInviteCode(" b2cz-31bp cpxw ")).toBe("B2CZ31BPCPXW");
  expect(normalizeRoomInviteCode("B2CZ-31BP-CPXI")).toBeUndefined();
  expect(normalizeRoomInviteCode("B2CZ-31BP")).toBeUndefined();
});

test("only a matching invitation supplies a code, independent of link layout and encoding", async () => {
  const room = "00000000-0000-0000-0000-000000000001";
  const key = "00000000-0000-0000-0000-000000000002";
  const url = "https://site.test/#" + roomHash(room, key, "minimal");
  const code = await roomInviteCode(room, url);
  expect(code).toBeDefined();
  expect(code).toBe(await roomInviteCode(room, `https://site.test/#room=${room}&invite=${key}`));
  expect(await roomInviteCode("other", url)).toBeUndefined();
  expect(await roomInviteCode(room, "https://site.test/#" + roomHash(room))).toBeUndefined();
  vi.stubGlobal("crypto", {});
  try { expect(await roomInviteCode(room, url)).toBeUndefined(); }
  finally { vi.unstubAllGlobals(); }
});
