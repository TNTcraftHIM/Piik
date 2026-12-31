import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { memberName } from "../src/client/channel/member-name";
import { historyProfileIds } from "../src/client/channel/message-history";
import { beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelRoomListItem } from "../src/client/channel/components/ChannelRoomListItem";
import { ChannelPeople } from "../src/client/channel/components/ChannelPeople";
import { ChannelActivityIndicators } from "../src/client/channel/components/ChannelUser";
import type { ChannelController } from "../src/client/channel/types";
import { firstUnreadMessageId, messageDateFormats, offlineRoomStatus, roomPeople, roomSessionViewing, receiveStageRoute, screenAudience, screenTitle, shareTitles, watchAudience } from "../src/client/channel/presentation";
import { messageSchema, snapshotSchema, watchActivitySchema } from "../src/client/channel/protocol";
import { say, setCopy, t } from "../src/client/ui/copy";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { AppPageMedia, type WatchMedia } from "../src/client/channel/watch-media";

beforeEach(() => setCopy({ lang: "zh" }));

const english: typeof say = (key, vars) => t("en", key, vars);
const chinese: typeof say = (key, vars) => t("zh", key, vars);

it("tells each reader of an offline room what they can do, and looks for a browser copy only for an eligible creator", () => {
  const state = snapshotSchema.parse({
    channel: { id: "site", name: "Site", icon: "couch", ownerId: "owner", roomCreationPolicy: "ordinary", askUnnamedMemberName: false,
      hostingMode: "lightweight", historyWindow: 1000, userCount: 2, rooms: [{
        id: "room", name: "Room", icon: "couch", creatorId: "creator", access: "public", hidden: false, hasPassword: false,
        voiceBitrate: 64000, relayCapacity: 2, can: ["read", "manage"], available: false, reading: false,
        participantSessionIds: [], lastMessageSeq: 1, fileActivity: [], capabilities: { attachments: true },
      }] },
    users: ["owner", "creator"].map(id => ({ id, name: id, version: "a".repeat(64) })),
    sessions: [], publications: [], voice: [], subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
  });
  const [owner, creator] = state.users.map(user => ({ ...user, avatar: null })), [room] = state.channel.rooms;
  const view = { state, self: creator, messagesByRoom: {} };
  const localHost = { channelId: state.channel.id, userId: creator.id };
  expect(offlineRoomStatus(view, room)).toEqual({ message: "room.offline.owner", localHost });
  const other = { ...view, self: owner };
  // Whatever the reason, everyone but the creator and the operator can only wait for the room.
  for (const offlineReason of [undefined, "disconnected", "stopped", "paused", "replaced", "future_reason"]) {
    expect(offlineRoomStatus(other, { ...room, offlineReason })).toEqual({ message: "room.offline.wait" });
    expect(offlineRoomStatus(other, { ...room, offlineReason, can: [] })).toEqual({ message: "room.offline.wait" });
  }
  // Whose share or voice ended with the room is not told that it will carry on.
  for (const ended of ["endedShareRooms", "endedVoiceRooms"])
    expect(offlineRoomStatus({ ...other, [ended]: new Set([room.id]) }, room)).toEqual({ message: "room.offline.unavailable" });
  expect(offlineRoomStatus(view, { ...room, offlineReason: "future_reason" })).toEqual({ message: "room.offline.owner", localHost });
  expect(offlineRoomStatus(view, { ...room, offlineReason: "stopped" })).toEqual({ message: "room.offline.owner", localHost });
  // The accepted copy of a replaced room may be the one stored here, so the channel decides a reopen.
  expect(offlineRoomStatus(view, { ...room, offlineReason: "replaced" })).toEqual({ message: "room.offline.owner", localHost });

  state.channel.roomCreationPolicy = "invite_only";
  expect(offlineRoomStatus(view, { ...room, offlineReason: "paused" })).toEqual({ message: "channel.error.roomCreationRestricted" });
  expect(offlineRoomStatus(other, { ...room, offlineReason: "paused" })).toEqual({ message: "room.offline.wait" });
  expect(offlineRoomStatus(view, room)).toEqual({ message: "channel.error.roomCreationRestricted" });
  const hidden = { ...room, access: "private" as const, hidden: true };
  expect(offlineRoomStatus(view, { ...hidden, hidden: false })).toEqual({ message: "channel.error.roomCreationRestricted" });
  expect(offlineRoomStatus(view, hidden).localHost).toEqual(localHost);
  expect(offlineRoomStatus(view, { ...hidden, hasPassword: true }).localHost).toBeUndefined();
  state.channel.roomCreationPolicy = "owner_only";
  expect(offlineRoomStatus(view, hidden).localHost).toBeUndefined();
  expect(offlineRoomStatus(other, { ...room, creatorId: owner.id }).localHost?.userId).toBe(owner.id);
  state.channel.hostingMode = "hosted";
  expect(offlineRoomStatus(view, { ...room, offlineReason: "replaced" })).toEqual({ message: "room.offline.wait" });
  expect(offlineRoomStatus(view, room)).toEqual({ message: "room.offline.wait" });
  state.channel.can = ["manage_site"];
  expect(offlineRoomStatus(other, room)).toEqual({ message: "room.offline.operator" });
});

it("numbers equal share titles by room and person across both kinds of share", () => {
  const screen = { id: "screen", kind: "screen" as const, roomId: "room", sessionId: "screen-endpoint", userId: "owner", audience: [],
    title: "video.test/watch", source: { kind: "window", name: "Window" }, paused: false };
  const watch = watchActivitySchema.parse({ id: "watch", roomId: "room", sessionId: "watch-endpoint", userId: "owner",
    source: { kind: "website", url: "https://video.test/watch?details=private" },
    playback: { timeline: "media", position: 0, paused: true, rate: 1, anchorTime: 0 }, viewers: [] });
  const titles = shareTitles({ publications: [screen, { ...screen, id: "other-room", roomId: "different-room" },
    { ...screen, id: "other-person", userId: "someone-else" }], watchActivities: [watch], users: [] }, (key, vars) => t("en", key, vars));
  expect(titles.get("screen:screen")).toEqual({ text: "video.test/watch (1)", base: "video.test/watch", ofPerson: false, suffix: "(1)" });
  expect(titles.get("watch:watch")?.text).toBe("video.test/watch (2)");
  expect(titles.get("screen:other-room")?.text).toBe("video.test/watch");
  expect(titles.get("screen:other-person")?.text).toBe("video.test/watch");
});

it("tells apart the untitled shares of people who have the same name", () => {
  const screen = (id: string, userId: string, name: string | null) => ({ id, kind: "screen" as const, roomId: "room", sessionId: userId, userId, audience: [],
    title: null, source: { kind: "screen", name }, paused: false });
  const users = ["a", "b", "c"].map(id => ({ id, name: id === "c" ? "Bo" : "An", version: "a".repeat(64) }));
  const titles = shareTitles({ publications: [screen("1", "a", null), screen("2", "b", null), screen("3", "c", null), screen("4", "c", null),
    screen("5", "c", "Editor")], watchActivities: [], users }, (key, vars) => t("en", key, vars));
  const [first, second] = ["1", "2"].map(id => titles.get(`screen:${id}`)!.text);
  expect(first).toMatch(/^An #\w{4}’s screen$/);
  expect(second).not.toBe(first);
  expect(titles.get("screen:3")).toEqual({ text: "Bo’s screen (1)", base: "Bo’s screen", ofPerson: true, suffix: "(1)" });
  expect(titles.get("screen:5")).toEqual({ text: "Editor", base: "Editor", ofPerson: false });
});

it.each([["https://www.youtube.com/embed/M7lc1UVf-VE", "YouTube"], ["https://peertube.tv/videos/embed/9c9de5e8-0a1e-484a-b099-e80766180a6d", "PeerTube"]])(
  "names an embedded video after its site, not its player's address: %s", (url, name) => {
    const watch = watchActivitySchema.parse({ id: "watch", roomId: "room", sessionId: "owner-page", userId: "owner", source: { kind: "website", url },
      playback: { timeline: "media", position: 0, paused: true, rate: 1, anchorTime: 0 }, viewers: [] });
    expect(shareTitles({ publications: [], watchActivities: [watch], users: [] }, key => key).get("watch:watch")?.text).toBe(name);
  });

it("adds the date to a message timestamp across local midnight", () => {
  const message = new Date(2026, 10, 20, 23, 59);
  const formats = messageDateFormats("en-US", new Intl.DateTimeFormat().resolvedOptions().timeZone);
  const sameDay = formats.clock(message, new Date(2026, 10, 20, 23, 59));
  const nextDay = formats.clock(message, new Date(2026, 10, 21));
  expect(sameDay).not.toContain("Nov");
  expect(nextDay).toContain("Nov 20");
  expect(formats.clock(message, new Date(2027, 0, 1))).toContain("2026");
});

it("writes a message's hour as its language writes a short time", () => {
  const at = new Date(Date.UTC(2026, 10, 20, 8, 5));
  const later = new Date(Date.UTC(2026, 10, 22, 12));
  expect(messageDateFormats("en-US", "UTC").clock(at, at)).toMatch(/^8:05\sAM$/);
  expect(messageDateFormats("en-US", "UTC").clock(at, later)).toMatch(/^Nov 20, 8:05\sAM$/);
  expect(messageDateFormats("zh-CN", "UTC").clock(at, at)).toBe("08:05");
  expect(messageDateFormats("zh-CN", "UTC").clock(at, later)).toMatch(/08:05$/);
});

it("projects joined watch people independently of transport and deduplicates their endpoints", async () => {
  const sessions = [["owner-page", "owner"], ["owner-app", "owner"], ["viewer-web", "viewer"], ["viewer-app", "viewer"], ["direct-web", "direct"], ["relay-endpoint", "relay"]];
  const activity = watchActivitySchema.parse({ id: "watch", roomId: "room", sessionId: "owner-page", userId: "owner",
    source: { kind: "website", url: "https://video.test/watch" }, playback: { timeline: "media" as const, position: 0, paused: true, rate: 1, anchorTime: 0 },
    viewers: ["owner-app", "viewer-web", "viewer-app", "direct-web", "retired"].map(sessionId => ({ sessionId, state: "joined" })) });
  const state = snapshotSchema.parse({ channel: { id: "site", name: "Site", icon: "couch", ownerId: "owner", roomCreationPolicy: "ordinary", askUnnamedMemberName: false, hostingMode: "lightweight", historyWindow: 1000, userCount: 4, rooms: [{
    id: "room", name: "Room", icon: "couch", creatorId: "owner", access: "public", hidden: false, hasPassword: false, voiceBitrate: 64000, relayCapacity: 2,
    can: ["read", "manage", "moderate", "remove"], available: true, reading: true, participantSessionIds: sessions.map(([id]) => id),
    lastMessageSeq: 0, fileActivity: [], capabilities: { attachments: true },
  }] }, users: ["owner", "viewer", "direct", "relay"].map(id => ({ id, name: id, version: "a".repeat(64) })),
    sessions: sessions.map(([id, userId]) => ({ id, userId, online: true, ...PRODUCT_VERSION })),
    publications: [], voice: [], subscriptions: [], watchActivities: [activity], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
  });
  expect(watchAudience(state, activity)).toEqual([
    { userId: "viewer", name: "viewer", avatar: undefined, state: "joined" },
    { userId: "direct", name: "direct", avatar: undefined, state: "joined" },
    { userId: "relay", name: "relay", avatar: undefined, state: "notWatching" },
  ]);
  expect(roomPeople(state, "room").map(({ userId, sharing, viewing }) => ({ userId, sharing, viewing }))).toEqual([
    { userId: "owner", sharing: true, viewing: "joined" }, { userId: "viewer", sharing: false, viewing: "joined" },
    { userId: "direct", sharing: false, viewing: "joined" }, { userId: "relay", sharing: false, viewing: undefined },
  ]);
  const remote = state.watchActivities[0].viewers.find(viewer => viewer.sessionId === "viewer-web")!;
  for (const observed of ["preparing", "active", "failed"] as const) {
    remote.state = observed;
    expect(roomPeople(state, "room").find(person => person.userId === "viewer")?.viewing).toBe(observed);
    expect(watchAudience(state, state.watchActivities[0]).find(person => person.userId === "viewer")?.state).toBe(observed);
  }
  remote.state = "joined";
  const { viewers: _viewers, ...oldActivity } = activity;
  expect(watchActivitySchema.safeParse(oldActivity).success).toBe(false);
  expect(watchAudience(state, { ...activity, viewers: [] })).toEqual(
    ["viewer", "direct", "relay"].map(userId => ({ userId, name: userId, avatar: undefined, state: "notWatching" })));
  const observedVideo = { readyState: 4, videoWidth: 640 };
  const video = observedVideo as HTMLVideoElement;
  const media: WatchMedia = { presentation: { kind: "video", element: video }, read: async () => ({ position: 0, paused: true, rate: 1, duration: 10, readyState: 4, ended: false, buffered: [[0, 10]] }),
    patch: async () => {}, ready: async () => {}, listen: () => () => {}, close() {} };
  const player = new WatchPlayer("room", false, media, () => {});
  const local = { sessionId: "viewer-web", watchPlayers: new Map([["watch", player]]) };
  const viewing = (userId: string) => roomPeople(state, "room", undefined, local).find(person => person.userId === userId)?.viewing;
  const localViewing = () => roomSessionViewing([], state.watchActivities, [], local);
  const audienceViewing = (userId: string) => watchAudience(state, state.watchActivities[0], undefined, local).find(person => person.userId === userId)?.state;
  try {
    player.blockedReason = "autoplay";
    expect(viewing("viewer")).toBe("joined");
    expect(localViewing()).toBe("joined");
    player.blockedReason = null;
    expect(viewing("viewer")).toBe("preparing"); // Metadata is not a composited frame.
    expect(localViewing()).toBe("preparing");
    expect(audienceViewing("viewer")).toBe("preparing");
    player.presentFrame();
    expect(viewing("viewer")).toBe("active");
    expect(localViewing()).toBe("active");
    expect(audienceViewing("viewer")).toBe("active");
    expect(audienceViewing("direct")).toBe("joined");
    player.blockedReason = "local-seek";
    expect(viewing("viewer")).toBe("joined");
    expect(localViewing()).toBe("joined");
    player.blockedReason = null;
    observedVideo.readyState = 1;
    expect(viewing("viewer")).toBe("preparing");
    expect(localViewing()).toBe("preparing");
    observedVideo.readyState = 4;
    expect(localViewing()).toBe("active");
    expect(viewing("direct")).toBe("joined");
    state.watchActivities[0].viewers = [{ sessionId: "viewer-app", state: "joined" as const }];
    expect(viewing("viewer")).toBe("joined"); // Same identity, different endpoint.
    expect(localViewing()).toBeUndefined();
    state.watchActivities[0].viewers = [{ sessionId: "viewer-web", state: "joined" as const }];
    player.blockedReason = "autoplay";
    player.error = "watch_media_failed";
    expect(viewing("viewer")).toBe("failed");
    expect(roomPeople(state, "room", undefined, local).find(person => person.userId === "viewer")?.failedPictures)
      .toEqual([{ name: "owner", title: "video.test/watch" }]);
    expect(localViewing()).toBe("failed");
    expect(audienceViewing("viewer")).toBe("failed");
  } finally { player.close(); }
  let sample = { position: 0, paused: true, rate: 1, duration: 10, readyState: 1, ended: false, buffered: null };
  const page = new AppPageMedia({ id: "native-page", selectedCandidateId: "native-video", read: async () => sample,
    patch: async () => {}, listen: () => () => {}, focus: async () => {}, close() {} });
  const originalPlayer = new WatchPlayer("room", false, page, () => {});
  local.watchPlayers.set("watch", originalPlayer);
  state.watchActivities[0].viewers = [{ sessionId: "viewer-web", state: "joined" as const }, { sessionId: "direct-web", state: "joined" as const }];
  try {
    originalPlayer.calibrate(0, performance.now());
    originalPlayer.update(activity.playback);
    await originalPlayer.sample();
    expect(viewing("viewer")).toBe("preparing");
    expect(localViewing()).toBe("preparing");
    expect(audienceViewing("viewer")).toBe("preparing");
    sample = { ...sample, readyState: 4 };
    await originalPlayer.sample();
    expect(viewing("viewer")).toBe("active");
    expect(localViewing()).toBe("active");
    expect(audienceViewing("viewer")).toBe("active");
    expect(viewing("direct")).toBe("joined");
    sample = { ...sample, readyState: 2, ended: true };
    await originalPlayer.sample();
    expect(viewing("viewer")).toBe("active");
    expect(localViewing()).toBe("active");
  } finally { originalPlayer.close(); }

});

it("labels a person's picture by its current delivery stage", () => {
  for (const [viewing, label] of [["preparing", "screen.waitingPicture"], ["active", "screen.pictureReceived"], ["failed", "screen.pictureFailed"], ["joined", "watch.joined"]] as const) {
    const html = renderToStaticMarkup(createElement(ChannelActivityIndicators, { viewing }));
    expect(html).toContain(`<button type="button" class="c3-participant-status" aria-label="${say(label)}"`);
    expect(html).toContain(`data-viewing="${viewing}"`);
    expect(html.includes("lr-spin")).toBe(viewing === "preparing");
  }
});

it("starts unread messages at another person without consuming earlier unread history", () => {
  const own = { id: "own", seq: 1, userId: "self" };
  const other = { id: "other", seq: 2, userId: "friend" };
  expect(firstUnreadMessageId([other], { after: 0, through: 2 }, "self", true)).toBeUndefined();
  expect(firstUnreadMessageId([other], { after: 1, through: 2 }, "self", true)).toBe("other");
  expect(firstUnreadMessageId([other], { after: 0, through: 2 }, "self", false)).toBe("other");
  expect(firstUnreadMessageId([own], { after: 0, through: 2 }, "self")).toBeUndefined();
  expect(firstUnreadMessageId([own, other], { after: 0, through: 2 }, "self")).toBe("other");
  expect(firstUnreadMessageId([other, { ...own, seq: 3 }], { after: 0, through: 3 }, "self")).toBe("other");
  expect(firstUnreadMessageId([own, other], { after: 2, through: 2 }, "self")).toBeUndefined();
  expect(firstUnreadMessageId([own, other], { through: 2 }, "self")).toBeUndefined();
  expect(firstUnreadMessageId([own, other], { after: 0, through: 2 }, "friend")).toBe("own");
});

describe("screen titles", () => {
  it("keeps a custom title across source replacement, then clears to the latest source", () => {
    const publication = { source: { kind: "screen" as const, name: "First window" }, title: null as string | null };
    expect(screenTitle(publication, "An", english)).toBe("First window");
    publication.title = "Movie night";
    publication.source.name = "Second window";
    expect(screenTitle(publication, "An", english)).toBe("Movie night");
    publication.title = null;
    expect(screenTitle(publication, "An", english)).toBe("Second window");
  });

  it("names a share without a name of its own after its person and preserves literal human titles", () => {
    expect(screenTitle({ source: { kind: "screen", name: null }, title: null }, "An", chinese)).toBe("An 的画面");
    expect(screenTitle({ source: { kind: "screen", name: null }, title: null }, "An", english)).toBe("An’s screen");
    expect(screenTitle({ source: { kind: "camera", name: null }, title: null }, "An", chinese)).toBe("An 的摄像头");
    expect(screenTitle({ source: { kind: "camera", name: null }, title: null }, "An", english)).toBe("An’s camera");
    const source = { kind: "future-Capture_42", name: null };
    expect(screenTitle({ source, title: null }, "An", english)).toBe("An’s screen");
    expect(screenTitle({ source, title: null }, "An", chinese)).toBe("An 的画面");
    expect(screenTitle({ source: { ...source, name: "Studio feed" }, title: null }, "An", english)).toBe("Studio feed");
    expect(screenTitle({ source: { ...source, name: "Studio feed" }, title: "Concert" }, "An", english)).toBe("Concert");
    expect(screenTitle({ source: { kind: "screen", name: "<窗口>" }, title: "<Movie>" }, "An", english)).toBe("<Movie>");
  });
});

it("shows each person's room activity across endpoints and keeps chat presence independent", () => {
  const state = snapshotSchema.parse({
    channel: { id: "site", name: "Site", icon: "couch", ownerId: "self", roomCreationPolicy: "ordinary", askUnnamedMemberName: false, hostingMode: "lightweight", historyWindow: 1000, userCount: 3, rooms: [{
      id: "room", name: "Room", icon: "couch", creatorId: "self", access: "public", hidden: false,
      hasPassword: false, voiceBitrate: 64000, relayCapacity: 2, can: ["read", "manage", "moderate", "remove"], available: true, reading: true,
      participantSessionIds: ["self-page", "self-helper", "chat-page"], lastMessageSeq: 0,
      fileActivity: [{ sessionId: "self-helper", sending: true, receiving: false }, { sessionId: "route-peer", sending: false, receiving: true }],
      capabilities: { attachments: true },
    }] }, users: ["self", "chat", "route"].map(id => ({ id, name: id, version: "a".repeat(64) })),
    sessions: [["self-page", "self"], ["self-helper", "self"], ["chat-page", "chat"], ["route-peer", "route"]]
      .map(([id, userId]) => ({ id, userId, online: true, ...PRODUCT_VERSION })),
    publications: [{ id: "screen", roomId: "room", sessionId: "self-helper", userId: "self", kind: "screen", paused: false,
      source: { kind: "screen", name: null }, title: null, audience: [{ sessionId: "self-page", state: "active" }],
      videoSettings: { ceiling: { resolution: { width: 1280, height: 720 }, maxFramerate: 30, maxBitrate: 4_000_000 }, degradationPreference: "balanced" },
    }], voice: [{ roomId: "room", sessionId: "self-page", muted: true, deafened: true }],
    subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
  });
  const share = state.publications[0];
  share.audience = [{ sessionId: "chat-page", state: "active" }, { sessionId: "chat-helper", state: "failed" }];
  state.sessions.push({ ...state.sessions.find(session => session.id === "chat-page")!, id: "chat-helper" });
  const preparation = { roomId: "room", bindingId: "binding", publicationId: share.id,
    pairId: "pair", flowId: "upstream", connectionId: "connection", peerId: "chat-helper", direction: "send", state: "unsuccessful" } as const;
  const incoming = { id: "browser", publicationId: share.id, inputFlowId: "upstream", selected: true };
  state.pairs = [{ id: "browser-pair", peerId: "chat-helper", canReceiveVideoLayers: false, rooms: ["room"], outgoing: [], incoming: [incoming] }];
  const receive = { ...preparation, direction: "receive" } as const;
  expect(receiveStageRoute(state, share, undefined, [{ ...receive, flowId: "other-viewer" }]).udpPreparation).toBeUndefined();
  expect(receiveStageRoute(state, share, undefined, [receive]).udpPreparation).toBe("unsuccessful");
  incoming.selected = false;
  expect(receiveStageRoute(state, share, undefined, [receive]).udpPreparation).toBeUndefined();
  state.pairs = [];
  const viewer = () => screenAudience(state, share, new Map(), [preparation]).find(person => person.userId === "chat");
  expect(viewer()).toMatchObject({ state: "active" });
  expect(viewer()?.udpPreparation).toBeUndefined();
  const chatSeat = () => roomPeople(state, "room").find(person => person.userId === "chat");
  expect(chatSeat()?.failedPictures).toBeUndefined();
  if (share.kind !== "screen") throw new Error("expected screen fixture");
  state.publications.push({ ...share, id: "second", title: "Kitchen", audience: [{ sessionId: "chat-page", state: "failed" }] });
  expect(chatSeat()).toMatchObject({ viewing: "active", failedPictures: [{ title: "Kitchen", name: "self" }] });
  share.title = "Kitchen";
  expect(chatSeat()?.failedPictures?.[0].title).toBe(say("screen.numberedTitle", { title: "Kitchen", number: "2" }));
  share.title = null;
  state.publications.pop();
  expect(chatSeat()?.failedPictures).toBeUndefined();
  share.audience.reverse();
  expect(viewer()?.udpPreparation).toBeUndefined();
  share.audience = [{ sessionId: "chat-helper", state: "failed" }];
  expect(viewer()).toMatchObject({ state: "failed", udpPreparation: "unsuccessful" });
  share.audience = [{ sessionId: "chat-page", state: "active", helperSessionId: "chat-helper" }];
  expect(viewer()).toMatchObject({ state: "active", udpPreparation: "unsuccessful" });
  share.audience[0].helperSessionId = "replacement-helper";
  expect(viewer()?.udpPreparation).toBeUndefined();
  delete share.audience[0].helperSessionId;
  expect(viewer()?.udpPreparation).toBeUndefined();
  share.audience = [{ sessionId: "self-page", state: "active" }];
  state.sessions.pop();
  expect(roomPeople(state, "room").map(person => person.userId)).toEqual(["self", "chat"]);
  const selfSeat = () => roomPeople(state, "room").find(person => person.userId === "self");
  expect(selfSeat()).toMatchObject({ voice: { microphone: false, deafened: true }, sharing: true, viewing: "active", sendingFiles: true, receivingFiles: false });
  state.publications[0].audience[0].state = "preparing";
  expect(selfSeat()?.viewing).toBe("preparing");
  const picture = state.publications.find(publication => publication.kind === "screen")!;
  picture.audience.push({ sessionId: "self-helper", state: "active" });
  expect(selfSeat()?.viewing).toBe("active");
  picture.audience.pop();
  state.publications[0].audience[0].state = "failed";
  expect(selfSeat()?.viewing).toBe("failed");
  state.publications[0].audience[0].state = "active";
  const room = state.channel.rooms[0];
  const streams = new Map<string, MediaStream>();
  const channel = { state, profiles: new Map(), streams, voicePlaybackByUser: new Map(), sessionId: "self-page", self: state.users[0],
    ownedScreens: new Set(), readByRoom: { room: 0 }, watchPlayers: new Map() } as unknown as ChannelController;
  const render = () => renderToStaticMarkup(createElement(ChannelRoomListItem, { channel, room, selected: true, settingsOpen: false, onOpenRoom() {}, onManage() {} }));
  const renderPeople = () => renderToStaticMarkup(createElement(ChannelPeople, { channel, roomId: "room", active: true }));
  expect(render()).toContain(say("room.item.showParticipants", { count: "2" }));
  const rows = renderPeople().split('data-user-id="');
  const owner = rows.find(row => row.startsWith('self"'));
  const member = rows.find(row => row.startsWith('route"'));
  // The channel's owner who also created the room carries both roles on one line.
  expect(owner).toContain(`<small>${say("channel.user.channelOwner")}、${say("channel.user.roomOwner")}</small>`);
  expect(owner).toContain("c3-member-trigger");
  expect(owner).not.toContain("c3-participant-status");
  expect(member).not.toContain(say("channel.user.roomOwner"));
  expect(member).not.toContain(say("channel.user.channelOwner"));
  expect(member).toContain("c3-member-trigger");
  expect(member).not.toContain(say("channel.roomParticipants.receivingFiles"));
  const navigationDescriptions = () => {
    const html = render();
    const ids = html.match(/<button[^>]*aria-label="Room"[^>]*aria-describedby="([^"]+)"/)?.[1];
    return (ids?.split(/\s+/) ?? []).map(id => html.match(new RegExp('id="' + id + '"[^>]*>([^<]+)<'))?.[1]);
  };
  const voiceJoined = say("channel.joinVoice.voiceJoined");
  expect(navigationDescriptions()).toEqual([`${voiceJoined}、${say("screen.shares", { count: "1" })}`]);
  state.watchActivities.push(watchActivitySchema.parse({ id: "watch", roomId: "room", sessionId: "route-peer", userId: "route",
    source: { kind: "website", url: "https://video.test/movie" }, viewers: [],
    playback: { timeline: "media", position: 0, paused: true, rate: 1, anchorTime: 0 } }));
  expect(navigationDescriptions()).toEqual([`${voiceJoined}、${say("screen.shares", { count: "2" })}`]);
  state.watchActivities.pop();
  state.subscriptions.push("screen");
  picture.audience.push({ sessionId: "self-helper", state: "active" });
  room.lastMessageSeq = 1;
  for (const [status, label] of [["preparing", "screen.waitingPicture"], ["active", "screen.pictureReceived"], ["failed", "screen.pictureFailed"]] as const) {
    picture.audience[0].state = status;
    expect(navigationDescriptions()).toEqual([say("room.item.unread"), `${voiceJoined}、${say(label)}`]);
  }
  room.lastMessageSeq = 0;
  picture.audience.pop();
  state.subscriptions.pop();
  picture.audience[0].state = "active";
  state.sessions.find(session => session.id === "self-helper")!.online = false;
  state.sessions.find(session => session.id === "route-peer")!.online = false;
  expect(renderPeople()).toContain('class="c3-user" data-user-id="self"');
  expect(renderPeople()).toContain('class="c3-user is-offline" data-user-id="route"');
  expect(roomPeople(state, room.id).map(({ userId, online }) => [userId, online])).toEqual([["self", true], ["chat", true]]);
  state.sessions.find(session => session.id === "self-page")!.online = false;
  expect(renderPeople()).toContain('class="c3-user is-offline" data-user-id="self"');
  expect(roomPeople(state, room.id).map(({ userId, online }) => [userId, online])).toEqual([["self", false], ["chat", true]]);
  expect(render()).toContain(say("room.item.showParticipants", { count: "2" }));
  expect(renderPeople()).toContain('data-user-id="route"');
  expect(roomPeople(state, room.id).map(user => user.userId)).toEqual(["self", "chat"]);
  // Someone who only chats keeps their place through a lost connection too, until the channel retires their session.
  const chatPage = state.sessions.find(session => session.id === "chat-page")!;
  chatPage.online = false;
  expect(roomPeople(state, room.id).map(({ userId, online }) => [userId, online])).toEqual([["self", false], ["chat", false]]);
  const sessions = state.sessions;
  state.sessions = sessions.filter(session => session !== chatPage);
  expect(roomPeople(state, room.id).map(user => user.userId)).toEqual(["self"]);
  state.sessions = sessions;
  chatPage.online = true;

  state.voice[0].deafened = false;
  state.voice.push({ roomId: room.id, sessionId: "route-peer", muted: false, deafened: false });
  state.publications.push({ roomId: room.id, sessionId: "route-peer", userId: "route", id: "voice", kind: "voice", paused: false, audience: [] });
  state.subscriptions.push("voice");
  streams.set("voice", {} as MediaStream);
  const listenLabel = say("voice.listenPerson");
  expect(renderPeople()).not.toContain(`aria-label="${listenLabel}"`);
  streams.clear();
  expect(renderPeople()).not.toContain(`aria-label="${listenLabel}"`);
  state.publications = [];
  state.voice = [];
  expect(roomPeople(state, room.id).map(({ userId, online }) => [userId, online])).toEqual([["self", false], ["chat", true]]);
});

it("distinguishes unnamed members, chosen names and missing profiles", () => {
  const first = "d1291eea-8073-41ff-90fa-81a7c50f0cf4", second = "04b8f197-b6c6-44a2-aa18-8ec594ea32d1";
  expect(memberName(first, "")).toMatch(/ #[2-9A-HJ-NP-Z]{4}$/);
  expect(memberName(first, "")).not.toBe(memberName(second, ""));
  expect(memberName(first, "Guest")).toBe("Guest");
  expect(memberName(first, undefined)).toBe(say("conversation.user"));
  const row = messageSchema.parse({ id: "copy", seq: 2, time: 10, text: "reply", attachments: [], userId: first, archivedAuthorName: "",
    reply: { seq: 1, userId: second, text: "original", archivedAuthorName: "", notify: false } });
  expect(historyProfileIds([row])).toEqual([]);
});

it("keeps the guest name and identity tag together", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const name = memberName(id, "");
  const tag = name.split(" ").at(-1)!;
  expect(tag).toMatch(/^#[2-9A-HJ-NP-Z]{4}$/);
  expect(name).toMatch(/^(Guest|\u8bbf\u5ba2) #[2-9A-HJ-NP-Z]{4}$/);
  expect(memberName(id, "", true)).toBe(name);
  expect(memberName(id, "Ada", true)).toBe(`Ada ${tag}`);
});
