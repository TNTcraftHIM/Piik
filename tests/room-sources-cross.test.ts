import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { snapshotSchema } from "../src/client/channel/protocol";
import { shareTitles } from "../src/client/channel/presentation";
import { say, setCopy } from "../src/client/ui/copy";
import { RECOVERY_MS } from "../src/shared/core-limits";
import type { WatchActivity } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { useRoomSources } from "../src/client/pages/room-workspace/use-room-sources";
import { mountReactDOM } from "./fixtures/react-dom";
import { useTurnedTheater } from "../src/client/pages/room-workspace/use-turned-theater";
import { followedPage } from "./fixtures/followed-page";

const rooms = ["one", "two"].map(id => ({ id, name: id, creatorId: "owner", available: true, can: ["read"],
  historyLineage: crypto.randomUUID(), delivery: { hostSessionId: "host", bindingId: crypto.randomUUID() } }));
const screen = (id: string, roomId: string) => ({ id, roomId, userId: "host", sessionId: "host", kind: "screen",
  paused: false, audience: [], title: "Movie", source: { kind: "screen", name: "Movie" } });
const a = screen("A", "one"), second = screen("X", "two");
const video = (id: string, predecessor: WatchActivity["predecessor"]): WatchActivity => ({
  id, userId: a.userId, roomId: a.roomId, sessionId: a.sessionId, viewers: [], predecessor, source: { kind: "website" },
  byteSource: { sessionId: a.sessionId, resourceId: crypto.randomUUID(), format: "file" },
  playback: { timeline: "media", position: 0, paused: false, rate: 1, anchorTime: 0 },
});
const frame = (live: typeof a[], watching = live.map(s => s.id), away: string[] = []): ChannelController => ({
  sessionId: "viewer", profiles: new Map(), ownedScreens: new Set(), pending: new Set(),
  receiveStage: () => undefined, shareTargets: () => [],
  state: { channel: { id: "site", rooms: rooms.map(room => away.includes(room.id) ? { ...room, available: false, historyLineage: undefined } : room) },
    users: [], sessions: live.map(source => ({ id: source.sessionId })), publications: live, subscriptions: watching, watchActivities: [], watchSubscriptions: [] },
} as unknown as ChannelController);
const withVideos = (videos: WatchActivity[], joined: string[] = []) => {
  const channel = frame([]);
  Object.assign(channel.state!, { watchActivities: videos, watchSubscriptions: joined.map(id => ({ id, mode: "peer" })) });
  return channel;
};

function tiles(channel: ChannelController, list: "activeSources" | "visibleScreens" = "activeSources") {
  let result: string[] = [];
  function Page() {
    result = useRoomSources(channel, "one", "full")[list].map(s => !("kind" in s) || s.kind !== "waiting" ? s.id
      : s.id + (s.roomAway ? ":room away" : s.recovering ? ":waiting" : ":ended")).sort();
    return null;
  }
  renderToStaticMarkup(createElement(Page));
  return result;
}

test("two waits update independently", () => {
  const { show, following } = followedPage();
  show(frame([a, second]));
  following.awaitRooms();
  const gone = frame([], [], ["two"]);
  expect(tiles(show(gone))).toEqual(["A:waiting", "X:room away"]);
  following.sourceWait(gone.state!, 0);
  following.sourceWait(gone.state!, RECOVERY_MS);
  expect(tiles(show(gone))).toEqual(["A:ended", "X:room away"]);
  expect(tiles(show(frame([a], ["A"], ["two"])))).toEqual(["A", "X:room away"]);
  following.expireRoomRecovery(new Set(["one"]));
  expect(tiles(show(gone))).toEqual(["X:room away"]);
});

test("only a new screen from the same person in the same room ends the wait for a departed session", () => {
  const { show, following } = followedPage();
  const next = { ...a, id: "new", sessionId: "other-device" };
  show(frame([a]));
  following.awaitRooms();
  expect(tiles(show(frame([])))).toEqual(["A:waiting"]);
  for (const other of [
    { ...next, sessionId: a.sessionId },
    { ...next, userId: "someone-else" },
    { ...next, roomId: "two" },
    { ...next, predecessor: { kind: "screen" as const, id: "sibling" } },
  ]) expect(tiles(show(frame([other], [])))).toEqual(["A:waiting"]);
  expect(tiles(show(frame([next], [])))).toEqual(["A:ended"]);
  const returned = { ...next, id: "returned", predecessor: { kind: "screen", id: "A" } };
  expect(tiles(show(frame([returned], [])))).toEqual(["returned"]);
});

test("an ended share leaves the stage to a live picture and is still followed", () => {
  const b = { ...screen("B", "one"), userId: "other", sessionId: "other" };
  const shown = (away: boolean, ...later: ChannelController[]) => {
    const { show, following } = followedPage();
    show(frame([a, b]));
    if (away) following.awaitRooms();
    return tiles(later.map(show).at(-1)!, "visibleScreens");
  };
  expect(shown(false, frame([b]))).toEqual(["B"]);
  expect(shown(true, frame([b]))).toEqual(["A:waiting", "B"]);
  expect(shown(false, frame([b]), frame([a, b]))).toEqual(["A", "B"]);
  expect(shown(false, frame([b]), frame([]))).toEqual(["A:ended", "B:ended"]);
});

test("turning the phone follows the visible picture while keeping the remembered focus", async () => {
  const { root } = mountReactDOM();
  const orientation = Object.assign(new EventTarget(), { type: "portrait-primary" });
  Object.assign(window, { screen: { width: 390, height: 844, orientation }, matchMedia: () => ({ matches: true }) });
  Object.assign(document, { defaultView: window });
  const { show, following } = followedPage();
  const b = { ...screen("B", "one"), userId: "other", sessionId: "other" };
  let sources!: ReturnType<typeof useRoomSources>;
  function Room({ channel, room }: { channel: ChannelController; room: string }) {
    sources = useRoomSources(channel, room, "full");
    useTurnedTheater(sources.turnedPictureId, sources.setTheater);
    return null;
  }
  const render = (channel: ChannelController, room = "one") =>
    act(() => root.render(createElement(Room, { channel: show(channel), room })));
  const turn = async (expected: string | null) => {
    await act(() => {
      orientation.type = "landscape-primary";
      orientation.dispatchEvent(new Event("change"));
    });
    expect(sources.theaterId).toBe(expected);
    await act(() => {
      orientation.type = "portrait-primary";
      orientation.dispatchEvent(new Event("change"));
    });
    expect(sources.theaterId).toBeNull();
  };
  try {
    await render(frame([a, b, second]));
    await turn(null);
    await act(() => sources.setSourceView({ roomId: "one", focusedId: "A" }));
    await turn("A");
    await render(frame([b, second]));
    expect(sources.focusedScreen).toBe("A");
    await turn("B");
    await render(frame([second]));
    expect(sources.visibleScreens.map(source => source.id).sort()).toEqual(["A", "B"]);
    await turn(null);
    await render(frame([a, b, second]));
    await turn("A");
    following.awaitRooms();
    await render(frame([b, second]));
    await turn("A");
    await render(frame([second]), "two");
    await turn("X");
    const own = frame([{ ...a, sessionId: "viewer", userId: "me" }], []);
    Object.assign(own, { ownedScreens: new Set(["A"]) });
    await render(own);
    expect(sources.visibleScreens.map(source => source.id)).toEqual(["A"]);
    await turn(null);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test.each(["a friend's picture", "a grid of two", "the chat"])("an own share that returns under a new id leaves %s in place", async view => {
  const { root } = mountReactDOM();
  let sources!: ReturnType<typeof useRoomSources>;
  function Room({ channel }: { channel: ChannelController }) { sources = useRoomSources(channel, "one", "full"); return null; }
  const friend = { ...screen("B", "one"), userId: "other", sessionId: "other" };
  const own = (id: string, extra: object = {}) => Object.assign(frame([{ ...screen(id, "one"), userId: "me", sessionId: "viewer", ...extra }, friend], ["B"]),
    { ownedScreens: new Set([id]) });
  const render = (channel: ChannelController) => act(() => root.render(createElement(Room, { channel })));
  try {
    await render(own("mine"));
    const focus = view === "the chat" ? { roomId: "one", chat: true } as const : { roomId: "one", focusedId: view === "a grid of two" ? null : "B" };
    await act(() => sources.setSourceView(focus));
    const predecessor = { kind: "screen", id: "mine" };
    await render(Object.assign(own("returning", { predecessor }), { recoveringShares: [{ kind: "screen", id: "returning", roomId: "one" }] }));
    expect(sources.activeFocus).toEqual(focus);
    await render(own("returning", { predecessor }));
    expect(sources.activeFocus).toEqual(focus);
    // An App puts its running share back by itself, too.
    await render(Object.assign(own("rebound", { predecessor: { kind: "screen", id: "returning" } }),
      { nativeShares: [{ id: "rebound", roomId: "one", roomName: "one", title: "Movie", returned: true }] }));
    expect(sources.activeFocus).toEqual(focus);
    // Another source the person puts in its place is a new start.
    await render(own("replaced", { predecessor: { kind: "screen", id: "returning" } }));
    expect(sources.activeFocus).toEqual({ roomId: "one", focusedId: "replaced" });
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("moving on to another share leaves only what its sharer has ended in that room", () => {
  const b = { ...screen("B", "one"), userId: "other", sessionId: "other" }, c = screen("C", "one");
  const { show, following } = followedPage();
  show(frame([a, b, second]));
  const moved = frame([c]);
  expect(tiles(show(moved))).toEqual(["A:ended", "B:ended", "C", "X:ended"]);
  following.moveOn("C", moved.state!);
  expect(tiles(show(moved))).toEqual(["B:ended", "C", "X:ended"]);
});

test.each(["may come back with its room", "is being followed to its successor"])("moving on to another share keeps one that %s", reason => {
  const { show, following } = followedPage();
  show(frame([a]));
  const c = screen("C", "one"), moved = frame([c]);
  if (reason === "may come back with its room") following.awaitRooms();
  else moved.state!.watchActivities = [video("B", { kind: "screen", id: "A" })];
  show(moved);
  following.moveOn("C", moved.state!);
  expect(tiles(show(frame([c])))).toEqual([reason === "may come back with its room" ? "A:waiting" : "A:ended", "C"]);
});

test.each(["at once", "after an attempt that was gone again", "after an attempt the page never rendered"])("theater follows its picture to the successor and leaves the stage's focus alone (%s)", outcome => {
  const b = { ...screen("B", "one"), userId: "other", sessionId: "other" };
  const next = (id: string, predecessor = "A") => Object.assign(screen(id, "one"), { predecessor: { kind: "screen", id: predecessor } });
  const { show } = followedPage();
  const frames = [show(frame([a, b]))];
  if (outcome !== "at once") {
    const attempt = show(frame([next("lost"), b], ["B"]));
    if (outcome === "after an attempt that was gone again") frames.push(attempt);
  }
  // A share that only names the picture, by another person, does not take its place.
  const stranger = { ...next("stranger"), userId: "other", sessionId: "other" };
  frames.push(show(frame([stranger, next("C", outcome === "after an attempt the page never rendered" ? "lost" : "A"), b], ["B"])));
  let entered = false, large: unknown;
  function Timeline() {
    const [index, move] = useState(0);
    const sources = useRoomSources(frames[index], "one", "full");
    if (!entered) {
      entered = true;
      sources.setSourceView({ roomId: "one", focusedId: "B" });
      sources.setTheater("A");
    } else if (index + 1 < frames.length) move(index + 1);
    large = [sources.theaterId, sources.focusedScreen];
    return null;
  }
  renderToStaticMarkup(createElement(Timeline));
  expect(large).toEqual(["C", "B"]);
});

test.each(["visible", "private", "fresh session", "dismiss", "original returns"] as const)("a pending successor recovers under the confirmed key (%s)", scenario => {
  const { show, following } = followedPage();
  show(frame([a]));
  const b = video("B", { kind: "screen", id: "A" });
  const pending = show(withVideos([b]));
  expect([...pending.waitingWatchPages!.keys()]).toEqual(["B"]);
  expect(tiles(pending)).toEqual(["B"]);
  if (scenario === "original returns") {
    following.awaitRooms(new Set(["one"]));
    expect(tiles(show(frame([a])))).toEqual(["A"]);
    return;
  }
  if (scenario === "fresh session") following.release(true);
  else following.awaitRooms(new Set(["one"]));
  const gone = frame([], [], ["one", "two"]);
  if (scenario === "private") gone.state!.channel.rooms = gone.state!.channel.rooms.map(room => ({ ...room, can: [] }));
  expect(tiles(show({ ...gone, sessionId: scenario === "fresh session" ? "new" : gone.sessionId }))).toEqual(["A:room away"]);
  if (scenario !== "dismiss") return;
  following.leave("A", "one");
  const next = show(withVideos([video("C", { kind: "watch", id: "B" })]));
  expect(next.waitingWatchPages!.size).toBe(0);
  expect(tiles(next)).toEqual([]);
});

test.each(["gap", "joined", "leave", "replaced", "same session", "coalesced", "second gap", "third attempt"] as const)("the next file after a pending handoff and reconnect (%s)", outcome => {
  const { show, following } = followedPage();
  show(frame([a]));
  const c = video("C", { kind: "watch", id: "B" }), d = video("D", { kind: "watch", id: "C" });
  expect(tiles(show(withVideos([video("B", { kind: "screen", id: "A" })])))).toEqual(["B"]);
  if (outcome === "same session") {
    expect(tiles(show(withVideos([])))).toEqual(["A:ended"]);
    expect(tiles(show(withVideos([c])))).toEqual(["C"]);
    expect(tiles(show(withVideos([])))).toEqual(["A:ended"]);
    return;
  }
  following.release(true);
  if (outcome !== "coalesced") expect(tiles(show(withVideos([])))).toEqual(["A:waiting"]);
  expect(tiles(show(withVideos([c])))).toEqual(["C"]);
  if (outcome === "gap") expect(tiles(show(withVideos([])))).toEqual(["A:waiting"]);
  if (outcome === "second gap") {
    expect(tiles(show(withVideos([])))).toEqual(["A:waiting"]);
    expect(tiles(show(withVideos([d])))).toEqual(["D"]);
  }
  if (outcome === "replaced" || outcome === "third attempt") expect(tiles(show(withVideos([d])))).toEqual(["D"]);
  if (outcome === "third attempt") expect(tiles(show(withVideos([])))).toEqual(["A:waiting"]);
  if (outcome === "leave") {
    following.leave("C", "one");
    expect(tiles(show(withVideos([c])))).toEqual([]);
  }
  if (outcome === "joined") {
    expect(tiles(show(withVideos([c], ["C"])))).toEqual(["C"]);
    expect(following.current("A")).toBeUndefined();
  }
});

test.each(["viewer reconnects", "room changes writer", "still connected"] as const)("a screen that moves on before this page joined it leaves one tile (%s)", scenario => {
  const { show, following } = followedPage();
  const moved = (id: string, before: string) => ({ ...a, id, sessionId: id, predecessor: { kind: "screen" as const, id: before } });
  show(frame([a]));
  expect(tiles(show(frame([moved("B", "A")], [])))).toEqual(["B"]);
  if (scenario === "viewer reconnects") following.release(true);
  if (scenario === "room changes writer") following.awaitRooms(new Set(["one"]));
  if (scenario !== "still connected") expect(tiles(show(frame([], [], scenario === "room changes writer" ? ["one"] : [])))).toEqual([scenario === "viewer reconnects" ? "A:waiting" : "A:room away"]);
  expect(tiles(show(frame([moved("C", "B")], [])))).toEqual(["C"]);
  expect(tiles(show(frame([moved("C", "B")])))).toEqual(["C"]);
});

test("a missing share keeps only the last display facts and renumbers in the current language", async () => {
  const { show } = followedPage();
  const named = { ...a, title: "video.test/movie" };
  const camera = { ...a, id: "camera", title: null, source: { kind: "camera", name: null } };
  const other = { ...camera, id: "other", userId: "another" };
  const watch = { ...video("watch", undefined), byteSource: { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "file" }, source: { kind: "media", url: "https://video.test/movie?token=fixture#secret" } };
  const snapshot = snapshotSchema.parse({
    channel: { id: "site", name: "Site", icon: "couch", ownerId: "host", roomCreationPolicy: "ordinary",
      askUnnamedMemberName: false, hostingMode: "lightweight", historyWindow: 100, userCount: 2, rooms: [{
        ...rooms[0], icon: "couch", access: "public", hidden: false, hasPassword: false, voiceBitrate: 64000, relayCapacity: null,
        participantSessionIds: [], fileActivity: [], reading: true, lastMessageSeq: 0, capabilities: { attachments: true },
      }] },
    users: ["host", "another"].map(id => ({ id, name: "Ada", version: "a".repeat(64) })),
    publications: [named, camera, other], subscriptions: [named.id, camera.id],
    watchActivities: [watch], watchSubscriptions: [{ id: watch.id, mode: "peer" }],
    sessions: [], voice: [], watchBytes: [], files: [],
    pairs: [{ id: "private-pair", peerId: "peer", rooms: ["one"], outgoing: [], incoming: [] }],
    iceServers: [{ urls: "turn:fixture.invalid", credential: "private-credential" }],
  });
  show({ ...frame([]), state: snapshot });
  const gone = show(frame([]));
  const metadata = JSON.stringify(gone.missingSources);
  expect(metadata).not.toMatch(/private-pair|private-credential|token=fixture|secret|byteSource|viewers|audience|playback|another/);
  const avatar = "data:image/png;base64,QUJD";
  const profiles = new Map([["host", { ...snapshot.users[0], avatar }]]);
  const cards = () => {
    let waiting: ReturnType<typeof useRoomSources>["waitingSources"] = [];
    function Page() {
      waiting = useRoomSources({ ...gone, profiles }, "one", "full").waitingSources;
      return null;
    }
    renderToStaticMarkup(createElement(Page));
    return waiting;
  };
  try {
    for (const lang of ["en", "zh"] as const) {
      await setCopy({ lang });
      const expected = shareTitles(snapshot, say);
      const items = cards();
      expect(items).toHaveLength(3);
      for (const card of items) {
        expect(card.displayTitle).toEqual(expected.get(card.sourceKind + ":" + card.id));
        expect(card).toMatchObject({ name: "Ada", avatar });
      }
      expect(items.find(item => item.id === "watch")?.title).toBe(lang === "en" ? "video.test/movie (2)" : "video.test/movie（2）");
      expect(items.find(item => item.id === "camera")?.title).toContain("Ada #");
    }
    profiles.set("host", { ...snapshot.users[0], version: "b".repeat(64), avatar });
    expect(cards().every(item => item.avatar === undefined)).toBe(true);
  } finally { await setCopy({ lang: "en" }); }
});
