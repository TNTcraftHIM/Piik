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
    publications: [],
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
  expect(following.recoveringViews().size).toBe(0);
  expect(following.observeSnapshot(live, live).nextWatches).toEqual([]);
  following.leave(source.id, source.roomId);
  expect(following.observeSnapshot(live, live).nextWatches).toEqual([]);
});

test("SourceFollowing.waitingIds keeps its Set identity when waiting sources are unchanged", () => {
  const following = new SourceFollowing(() => false, () => true, () => false);
  const empty1 = following.waitingIds();
  const empty2 = following.waitingIds();
  expect(empty2).toBe(empty1);
  expect(empty1.size).toBe(0);

  const initial = snapshot(
    [watchActivity("watch-1", "https://example.org/a.mp4")],
    [{ id: "watch-1", mode: "direct" }],
  );
  following.observeSnapshot(initial, undefined);
  expect(following.waitingIds()).toBe(empty1);

  const successor = snapshot(
    [watchActivity("watch-2", "https://example.org/b.mp4", { kind: "watch", id: "watch-1" })],
    [],
  );
  const followingSuccessor = new SourceFollowing(() => false, id => id === "watch-1", () => false);
  followingSuccessor.observeSnapshot(initial, undefined);
  const beforeWait = followingSuccessor.waitingIds();
  expect(beforeWait.size).toBe(0);

  followingSuccessor.observeSnapshot(successor, initial);
  const waiting1 = followingSuccessor.waitingIds();
  const waiting2 = followingSuccessor.waitingIds();
  expect(waiting1).not.toBe(beforeWait);
  expect([...waiting1]).toEqual(["watch-2"]);
  expect(waiting2).toBe(waiting1);

  followingSuccessor.decline("watch-2", "room", false);
  const afterDecline = followingSuccessor.waitingIds();
  expect(afterDecline).not.toBe(waiting1);
  expect(afterDecline.size).toBe(0);
  expect(followingSuccessor.waitingIds()).toBe(afterDecline);
});
