import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { snapshotSchema } from "../src/client/channel/protocol";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { roomPeople, roomActivityPeople } from "../src/client/channel/presentation";
import { ChannelCouch } from "../src/client/channel/components/ChannelCouch";
import { ChannelUser } from "../src/client/channel/components/ChannelUser";
import { setCopy } from "../src/client/ui/copy";

test("source-confirmed control flows through the actual participant projection to both people surfaces", () => {
  setCopy({ lang: "en" });
  const state = snapshotSchema.parse({
    channel: { id: "site", name: "Site", icon: "couch", ownerId: "host", roomCreationPolicy: "ordinary", askUnnamedMemberName: false,
      hostingMode: "lightweight", historyWindow: 1000, userCount: 2, rooms: [{
        id: "room", name: "Room", icon: "couch", creatorId: "host", access: "public", hidden: false,
        hasPassword: false, voiceBitrate: 64000, relayCapacity: null, can: ["read"], available: true, reading: true,
        participantSessionIds: ["host-app", "viewer-web", "viewer-app"], lastMessageSeq: 0, fileActivity: [], capabilities: { attachments: true },
      }] },
    users: ["host", "viewer"].map(id => ({ id, name: id, version: "a".repeat(64) })),
    sessions: [["host-app", "host"], ["viewer-web", "viewer"], ["viewer-app", "viewer"]]
      .map(([id, userId]) => ({ id, userId, online: true, ...PRODUCT_VERSION })),
    publications: [{ id: "screen", roomId: "room", sessionId: "host-app", userId: "host", kind: "screen", paused: false,
      source: { kind: "screen", name: "Desktop" }, title: null,
      audience: [{ sessionId: "viewer-web", state: "active", controlling: false }, { sessionId: "viewer-app", state: "active" }] }],
    voice: [], subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
  });
  const seat = () => roomPeople(state, "room").find(person => person.userId === "viewer")!;
  const row = () => renderToStaticMarkup(createElement(ChannelUser, {
    id: "viewer", name: "viewer", self: false, owner: false, online: true,
    roomActivity: roomActivityPeople(state, "room").find(person => person.id === "viewer"),
  }));
  const couch = () => renderToStaticMarkup(createElement(ChannelCouch, {
    people: roomPeople(state, "room"), selfUserId: "viewer", session: null,
  }));
  expect(seat().controlling).toBeUndefined();
  expect(couch()).not.toContain("Participating in remote control");
  state.publications[0].audience[0].controlling = true;
  expect(roomPeople(state, "room").filter(person => person.userId === "viewer")).toHaveLength(1);
  expect(seat().controlling).toBe(true);
  expect(couch()).toContain("Participating in remote control");
  expect(row()).toContain("Participating in remote control");
  state.publications[0].audience[0].controlling = false;
  expect(seat().viewing).toBe("active");
  expect(row()).not.toContain("Participating in remote control");
  expect(couch()).not.toContain("Participating in remote control");
});
