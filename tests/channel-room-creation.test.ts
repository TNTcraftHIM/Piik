import { expect, test } from "vitest";
import { roomCreationPolicySchema } from "../src/client/channel/protocol";
import { recentRoom, roomCreationPolicyFor, roomDraft, roomSettings, roomSettingsPatch } from "../src/client/channel/room-creation";

test.each(roomCreationPolicySchema.options)("the %s policy applies only to guests", roomCreationPolicy => {
  const channel = { ownerId: "owner", roomCreationPolicy };
  expect(roomCreationPolicyFor(channel, "guest")).toBe(roomCreationPolicy);
  expect(roomCreationPolicyFor(channel, "owner")).toBe("ordinary");
});

test("an invitation-only form or quick launch ignores public and password draft choices", () => {
  const draft = { ...roomDraft(), name: " Garden ", hidden: false, password: "old choice" };
  expect(roomSettings(draft, true)).toMatchObject({ name: "Garden", access: "private", hidden: true, password: null });
  expect(roomSettings({ ...draft, access: "private" }, true)).toMatchObject({ hidden: true, password: null });
  expect(roomSettings({ ...draft, access: "private" })).toMatchObject({ access: "private", hidden: false, password: "old choice" });
});

const currentRoom = {
  name: "Garden", icon: "couch", reading: true, picture: "original", relayCapacity: 3, voiceBitrate: 64_000,
  serviceRelay: { enabled: true, available: false, required: [] },
};

test("reverting room edits leaves nothing to save, even when the channel now requires invitations", () => {
  const room = { ...currentRoom, access: "private", hidden: false, hasPassword: true } as const;
  const reverted = {
    name: " Garden ", icon: room.icon, picture: room.picture, access: room.access, hidden: room.hidden,
    relayCapacity: 3, voiceBitrate: 64_000, allowServiceRelay: true, password: "", removePassword: false,
  };
  expect(roomSettingsPatch(reverted, room)).toStrictEqual({});
  expect(roomSettingsPatch(reverted, room, true)).toStrictEqual({});
  expect(roomSettingsPatch({ ...reverted, name: " Spring " }, room)).toStrictEqual({ name: "Spring" });
  expect(roomSettingsPatch({ ...reverted, name: "   " }, room)).toStrictEqual({ name: "" });
  expect(roomSettingsPatch({ ...reverted, password: "new" }, room)).toStrictEqual({ password: "new" });
});

test("clearing a limit or picture and disabling forwarding depend on the current room values", () => {
  const room = { ...currentRoom, access: "private", hidden: false, hasPassword: true } as const;
  const edits = { relayCapacity: null, picture: null, allowServiceRelay: false, removePassword: true };
  expect(roomSettingsPatch(edits, room)).toStrictEqual({
    relayCapacity: null, picture: null, allowServiceRelay: false, password: null,
  });
  const updated = { ...room, relayCapacity: null, picture: undefined, hasPassword: false,
    serviceRelay: { ...room.serviceRelay, enabled: false } };
  expect(roomSettingsPatch(edits, updated)).toStrictEqual({});
  expect(roomSettingsPatch(edits, { ...updated, reading: false })).toStrictEqual({ picture: null });
});

test("room edits never enable a missing forwarding service or clear a saved permission implicitly", () => {
  const room = { ...currentRoom, access: "public", hidden: false, hasPassword: false } as const;
  const off = { ...room, serviceRelay: { ...room.serviceRelay, enabled: false } };
  const draft = { allowServiceRelay: true, name: "New name" };
  expect(roomSettingsPatch(draft, { ...off, serviceRelay: { ...off.serviceRelay, available: true } })).toEqual(draft);
  expect(roomSettingsPatch(draft, off)).toEqual({ name: draft.name });
  expect(roomSettingsPatch(draft, { ...off, serviceRelay: undefined })).toEqual({ name: draft.name });
  expect(roomSettingsPatch({ name: draft.name }, room)).toEqual({ name: draft.name });
  expect(roomSettingsPatch({ allowServiceRelay: false }, room)).toEqual({ allowServiceRelay: false });
});

test("room edits only send changed fields and preserve explicit picture and password removal", () => {
  const room = { ...currentRoom, access: "private", hidden: false, hasPassword: true } as const;
  expect(roomSettingsPatch({ name: " New name " }, room)).toEqual({ name: "New name" });
  expect(roomSettingsPatch({ picture: null, password: "", removePassword: true }, room)).toEqual({ picture: null, password: null });
  expect(roomSettingsPatch({ access: "public", password: "", removePassword: false }, room)).toEqual({ access: "public" });
});

test("a remote switch to public omits private drafts unless the manager explicitly selects private", () => {
  const room = { ...currentRoom, access: "public", hidden: false, hasPassword: false } as const;
  const draft = { name: "Renamed", hidden: true, password: "new password" };
  expect(roomSettingsPatch(draft, room)).toEqual({ name: "Renamed" });
  expect(roomSettingsPatch({ ...draft, access: "private" }, room)).toEqual({ ...draft, access: "private" });
});

test("policy changes discard admission drafts and send only necessary invitation-only constraints", () => {
  const stale = { name: " Renamed ", access: "public", hidden: false, password: "old draft" } as const;
  const compliant = { ...currentRoom, access: "private", hidden: true, hasPassword: false } as const;
  expect(roomSettingsPatch(stale, compliant, true)).toEqual({ name: "Renamed" });
  const oldRoom = { ...currentRoom, access: "public", hidden: false, hasPassword: true } as const;
  expect(roomSettingsPatch(stale, oldRoom, true)).toEqual({ name: "Renamed", access: "private", hidden: true, password: null });
  expect(roomSettingsPatch({ password: "old draft" }, oldRoom, true)).toEqual({});
});

test("the last visit can be a friend's room and never falls back to a previous sharing room", () => {
  const mine = { id: "shared", creatorId: "me", can: ["read", "manage"] };
  const friend = { id: "friend", creatorId: "friend", can: ["read"] };
  const rooms = [mine, friend, { ...friend, id: "locked", can: [] }];
  expect(recentRoom(rooms, "friend")).toBe(friend);
  for (const id of ["deleted", "locked", undefined]) expect(recentRoom(rooms, id)).toBeUndefined();
});
