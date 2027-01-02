import { expect, test } from "vitest";
import { SourceFollowing } from "../src/client/channel/source-following";
import type { ChannelSnapshot, WatchActivity } from "../src/client/channel/protocol";

function watchActivity(id: string, url: string, predecessor?: WatchActivity["predecessor"]): WatchActivity {
  return {
    id,
    roomId: "room",
    userId: "host",
    sessionId: "host-session",
    source: { kind: "media", url },
    playback: { timeline: "media", position: 0, paused: false, rate: 1, anchorTime: 0 },
    viewers: [],
    ...(predecessor && { predecessor }),
  };
}

function snapshot(watchActivities: WatchActivity[], watchSubscriptions: ChannelSnapshot["watchSubscriptions"] = []): ChannelSnapshot {
  return {
    channel: {
      id: "site",
      rooms: [{ id: "room", available: true, can: ["read"] }],
    },
    users: [], publications: [],
    subscriptions: [],
    watchActivities,
    watchSubscriptions,
  } as unknown as ChannelSnapshot;
}

test("a fresh viewer session rejoins a confirmed watch once without inventing a predecessor", () => {
  const source = watchActivity("watch", "https://example.org/a.mp4");
  let playing = true;
  const following = new SourceFollowing(() => false, () => playing, () => false);
  following.preferRoute(source.id, "peer", source.roomId);
  following.observeSnapshot(snapshot([source], [{ id: source.id, mode: "peer" }]), undefined);
  playing = false;
  following.release(true);
  expect(following.observeSnapshot(snapshot([{ ...source, userId: "other" }]), undefined).nextWatches).toEqual([]);
  const live = snapshot([source]);
  expect(following.observeSnapshot(live, undefined).nextWatches).toEqual([source]);
  expect(following.waitingFor(source.id)).toMatchObject({ browser: true, priorMode: "peer", preference: "peer" });
  expect(following.waitingFor(source.id)?.predecessor).toBeUndefined();
  expect(following.missingSources(snapshot([]))).toEqual([]);
  expect(following.observeSnapshot(live, live).nextWatches).toEqual([]);
  following.leave(source.id, source.roomId);
  expect(following.observeSnapshot(live, live).nextWatches).toEqual([]);
});

test("a confirmed watch continues past a successor that was gone before this page joined it", () => {
  const source = watchActivity("one", "https://example.org/a.mp4");
  const second = watchActivity("two", "https://example.org/b.mp4", { kind: "watch", id: source.id });
  const third = watchActivity("three", "https://example.org/c.mp4", { kind: "watch", id: second.id });
  const following = new SourceFollowing(() => false, id => id === source.id, () => false);
  const states = [snapshot([source], [{ id: source.id, mode: "peer" }]), snapshot([second]), snapshot([]), snapshot([third])];
  const next = states.map((state, index) => {
    const { nextWatches } = following.observeSnapshot(state, states[index - 1]);
    const waiting = following.waitingFor(second.id);
    if (waiting && !state.watchActivities.length) following.stopWaiting(second.id, waiting);
    return nextWatches;
  });
  expect(next).toEqual([[], [second], [], [third]]);
  expect(following.waitingFor(third.id)).toMatchObject({ priorMode: "peer", predecessor: { kind: "watch", id: second.id } });
  // Leaving any source of the chain ends it.
  following.leave(third.id, third.roomId);
  expect(following.observeSnapshot(snapshot([{ ...third, id: "four", predecessor: { kind: "watch", id: second.id } }]), states[3]).nextWatches).toEqual([]);
});

test("a source keeps the sound its viewer set until they leave it, and hands it to the source that replaces it", () => {
  const screen = { kind: "screen", id: "one", userId: "host", roomId: "room", sessionId: "session", title: null, source: { kind: "screen", name: null } };
  const following = new SourceFollowing(id => id === "one", () => false, () => false);
  const live = { ...snapshot([]), publications: [screen], subscriptions: ["one"] } as unknown as ChannelSnapshot;
  const sound = { level: 1.6, muted: true };
  following.observeSnapshot(live, undefined);
  following.setSound("one", sound);
  const retrying = { ...live, subscriptions: [] };
  following.observeSnapshot(retrying, live);
  following.retireIfGone("one", retrying);
  const gone = { ...live, publications: [], subscriptions: [] };
  following.observeSnapshot(gone, retrying);
  expect(following.sound("one")).toEqual(sound);
  const back = { ...live, publications: [{ ...screen, id: "two", predecessor: { kind: "screen", id: "one" } }] } as unknown as ChannelSnapshot;
  expect(following.observeSnapshot(back, gone).nextScreens.map(screen => screen.id)).toEqual(["two"]);
  expect(following.sound("two")).toEqual(sound);
  following.leave("two", "room");
  following.observeSnapshot(back, back);
  expect(following.sound("two")).toBeUndefined();
});

test("a refused picture retry cannot follow a successor named by the next snapshot", () => {
  let watching = true;
  const following = new SourceFollowing(id => id === "one" && watching, () => false, () => false);
  const screen = { kind: "screen", id: "one", userId: "host", roomId: "room", sessionId: "session", title: null, source: { kind: "screen", name: null } };
  const live = { ...snapshot([]), publications: [screen], subscriptions: ["one"] } as unknown as ChannelSnapshot;
  const retrying = { ...live, subscriptions: [] };
  following.observeSnapshot(live, undefined);
  following.observeSnapshot(retrying, live);
  watching = false;
  const next = { ...retrying, publications: [{ ...screen, id: "two", predecessor: { kind: "screen", id: "one" } }] } as unknown as ChannelSnapshot;
  expect(following.observeSnapshot(next, retrying).nextScreens).toEqual([]);
});

test("another device of the same account cannot take a local watch by arriving first", () => {
  const local = (id: string): WatchActivity => {
    const sessionId = crypto.randomUUID();
    return { ...watchActivity(id, ""), sessionId, source: { kind: "website" },
      byteSource: { sessionId, resourceId: crypto.randomUUID(), format: "file" } };
  };
  const prior = local("prior"), sibling = local("sibling");
  const returned = { ...local("returned"), predecessor: { kind: "watch" as const, id: prior.id } };
  const following = new SourceFollowing(() => false, id => id === prior.id, () => false);
  const live = snapshot([prior, sibling], [{ id: prior.id, mode: "peer" }]);
  following.observeSnapshot(live, undefined);
  const gap = snapshot([sibling]);
  expect(following.observeSnapshot(gap, live).nextWatches).toEqual([]);
  if (following.current(prior.id)) following.retireIfGone(prior.id, gap);
  expect(following.observeSnapshot(snapshot([sibling, returned]), gap).nextWatches).toEqual([returned]);
});

test.each(["A", "B", "stranger", "revoked", "cancelled", "released"] as const)(
  "viewer sound follows only the valid watch chain after a pending successor disappears (%s)", scenario => {
    const watch = (id: string, prior?: string) => watchActivity(id, "https://example.org/movie.mp4",
      prior ? { kind: "watch", id: prior } : undefined);
    const following = new SourceFollowing(() => false, id => id === "A", () => false);
    const a = snapshot([watch("A")], [{ id: "A", mode: "direct" }]);
    const b = snapshot([watch("B", "A")]);
    const gap = snapshot([]);
    following.observeSnapshot(a, undefined);
    const sound = { level: .37, muted: true };
    following.setSound("A", sound);
    following.observeSnapshot(b, a);
    expect(following.sound("B")).toEqual(sound);
    following.observeSnapshot(gap, b);
    following.stopWaiting("B", following.waitingFor("B")!);
    if (scenario === "revoked") following.expireRoomRecovery(new Set(["room"]));
    if (scenario === "cancelled") following.leave("A", "room");
    if (scenario === "released") following.release(false);
    const c = watch("C", scenario === "A" ? "A" : "B");
    if (scenario === "stranger") c.userId = "other";
    const result = following.observeSnapshot(snapshot([c]), gap);
    const valid = scenario === "A" || scenario === "B";
    expect(result.nextWatches).toEqual(valid ? [c] : []);
    expect(following.sound("C")).toEqual(valid ? sound : undefined);
    if (scenario !== "stranger") expect(following.sound("B")).toBeUndefined();
  });

test("an unrelated predecessor claim cannot steal a viewer's volume before a valid replacement", () => {
  const a = watchActivity("A", "https://example.org/a.mp4");
  const c = watchActivity("C", "https://example.org/c.mp4", { kind: "watch", id: a.id });
  const stranger = { ...c, id: "other", userId: "stranger" };
  const following = new SourceFollowing(() => false, id => id === a.id, () => false);
  const first = snapshot([a], [{ id: a.id, mode: "direct" }]);
  following.observeSnapshot(first, undefined);
  const sound = { level: 1.4, muted: false };
  following.setSound(a.id, sound);
  following.observeSnapshot(snapshot([stranger, c]), first);
  expect(following.sound(stranger.id)).toBeUndefined();
  expect(following.sound(c.id)).toEqual(sound);
  following.leave(c.id, c.roomId);
  following.setSound(c.id, sound);
  expect(following.sound(c.id)).toBeUndefined();
});

test.each(["allowed", "denied", "closed"])("a private watch keeps its sound until the writer answers (%s)", outcome => {
  const source = watchActivity("first", "https://example.org/a.mp4");
  const next = watchActivity("next", "https://example.org/b.mp4", { kind: "watch", id: source.id });
  const following = new SourceFollowing(() => false, id => id === source.id, () => false);
  const initial = snapshot([source], [{ id: source.id, mode: "direct" }]);
  following.observeSnapshot(initial, undefined);
  const sound = { level: 0.31, muted: true };
  following.setSound(source.id, sound);
  following.release(true);
  const summary = snapshot([]);
  Object.assign(summary.channel.rooms[0], { can: [], unanswered: true });
  expect(following.observeSnapshot(summary, undefined).nextWatches).toEqual([]);
  expect(following.sound(source.id)).toEqual(sound);
  if (outcome === "closed") following.leave(source.id, source.roomId);
  if (outcome === "denied") {
    const denied = snapshot([]);
    denied.channel.rooms[0].can = [];
    following.observeSnapshot(denied, summary);
  }
  expect(following.observeSnapshot(snapshot([next]), summary).nextWatches).toEqual(outcome === "allowed" ? [next] : []);
  expect(following.sound(next.id)).toEqual(outcome === "allowed" ? sound : undefined);
  expect(following.sound(source.id)).toBeUndefined();
});

test("a share that ended stays ended when its room changes writer, and can still be continued", () => {
  const a = watchActivity("a", "https://example.org/video.mp4");
  let playing = true;
  const following = new SourceFollowing(() => false, () => playing, () => false);
  const first = snapshot([a], [{ id: a.id, mode: "peer" }]);
  following.observeSnapshot(first, undefined);
  const ended = snapshot([]);
  following.observeSnapshot(ended, first);
  playing = false;
  expect(following.missingSources(ended)).toMatchObject([{ id: a.id, returning: false }]);
  following.awaitRooms(new Set(["room"]));
  const away = { ...ended, channel: { ...ended.channel, rooms: [{ id: "room", available: false }] } } as unknown as ChannelSnapshot;
  following.observeSnapshot(away, ended);
  expect(following.missingSources(away)).toMatchObject([{ id: a.id, returning: false }]);
  following.observeSnapshot(ended, away);
  expect(following.missingSources(ended)).toMatchObject([{ id: a.id, returning: false }]);
  expect(following.sourceWait(ended, 0)).toEqual({ due: Infinity, ended: false });
  const next = watchActivity("b", "https://example.org/next.mp4", { id: a.id, kind: "watch" } as WatchActivity["predecessor"]);
  expect(following.observeSnapshot(snapshot([next]), ended).nextWatches).toEqual([next]);
});

test("moving on keeps live siblings and sources still returning with their room", () => {
  const [a, b, c] = ["a", "b", "c"].map(id => watchActivity(id, "https://example.org/video.mp4"));
  const following = new SourceFollowing(() => false, () => true, () => false);
  const first = snapshot([a, b], [a, b].map(({ id }) => ({ id, mode: "peer" })));
  following.observeSnapshot(first, undefined);
  following.release(true);
  const next = snapshot([b, c], [b, c].map(({ id }) => ({ id, mode: "peer" })));
  following.observeSnapshot(next, first);
  following.moveOn(c.id, next);
  expect(following.missingSources(next)).toMatchObject([{ id: a.id, returning: true }]);
  const { due } = following.sourceWait(next, 0);
  following.sourceWait(next, due);
  expect(following.missingSources(next)).toMatchObject([{ id: a.id, returning: false }]);
  expect(following.follows(b.id)).toBe(true);
  expect(following.follows(c.id)).toBe(true);
});
