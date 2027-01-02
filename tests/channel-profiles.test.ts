import { act, createElement } from "react";
import { mountReactDOM } from "./fixtures/react-dom";
import { useProfileAvatars } from "../src/client/channel/use-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelProfiles, type ChannelProfilesPort } from "../src/client/channel/channel-profiles";
import type { ChannelSnapshot, ChannelUser } from "../src/client/channel/protocol";
import type { ChannelView } from "../src/client/channel/types";

type Query = { ids?: string[]; after?: string; query?: string; omitAvatars?: boolean };
const picture = (id: string) => `data:image/png;base64,${id}`;

/** A channel whose members all have pictures. `carries` is how long the line takes for each. */
function channel(count: number, { carries = 0, older = false, lost = new Set<string>() } = {}) {
  const people = new Map(Array.from({ length: count }, (_, index) => [`p${index}`, { id: `p${index}`, name: `P${index}`, avatar: picture(`p${index}`) as string | null, version: "1" }]));
  const asked: Query[] = [];
  let flying = 0, most = 0;
  let socket: WebSocket | null = {} as WebSocket;
  let view = { profiles: new Map<string, ChannelUser>(), self: null, sessionId: "me",
    state: { users: [...people.values()].map(({ id, name, version }) => ({ id, name, version })), sessions: [], channel: { rooms: [] } } as unknown as ChannelSnapshot } as unknown as ChannelView;
  const request = async ({ type: _type, ...query }: Query & { type: string }) => {
    if (!socket) throw new Error("disconnected");
    asked.push(query);
    const found = (query.ids ? query.ids.flatMap(id => people.get(id) ?? []) : [...people.values()]).map(person => ({ ...person }));
    const omitted = query.omitAvatars && !older;
    if (!omitted) { flying++; most = Math.max(most, flying); if (carries) await new Promise(resolve => setTimeout(resolve, carries * found.length)); flying--; }
    if (!socket) throw new Error("disconnected");
    if (!omitted && found.some(person => lost.has(person.id))) throw new Error("request_timeout");
    return { profiles: omitted ? found.map(person => ({ ...person, avatar: null })) : found, total: found.length, nextCursor: null,
      ...(omitted && { omittedAvatars: found.filter(person => person.avatar).map(person => person.id) }) };
  };
  const profiles = new ChannelProfiles({ view: () => view, request: request as unknown as ChannelProfilesPort["request"], socket: () => socket, historyIds: () => [],
    beforePictures: () => undefined, patch: patch => { view = { ...view, ...patch }; } });
  const ids = [...people.keys()], pictures = () => asked.filter(query => !query.omitAvatars).map(query => query.ids!);
  return { profiles, people, ids, asked, pictures, current: () => view.profiles, most: () => most, known: (id: string) => view.profiles.get(id),
    disconnect: () => { socket = null; profiles.cancelRead(); },
    reconnect() {
      socket = {} as WebSocket;
      const restored = profiles.welcome({ id: "self", name: "", avatar: null, version: "1" }, view.state!.users, true);
      view = { ...view, profiles: restored };
    },
    offline: (id: string) => { view = { ...view, state: { ...view.state!, users: view.state!.users.filter(user => user.id !== id) } }; },
    rename: (id: string, change: Partial<ChannelUser>) => { Object.assign(people.get(id)!, change); view = { ...view, state: { ...view.state!, users: view.state!.users.map(user => user.id === id ? { ...user, ...change } : user) } as ChannelSnapshot }; } };
}
const settled = () => vi.advanceTimersByTimeAsync(60_000);

describe("reading people", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("gives every name before the first picture, then reads the pictures one short batch after another", async () => {
    const { profiles, ids, asked, pictures, most, known } = channel(32);
    const users = await profiles.load(ids);
    expect(asked[0]).toEqual({ ids, omitAvatars: true });
    expect(users.map(user => user.name)).toEqual(ids.map(id => id.toUpperCase()));
    expect(users[31]!.avatarUnread).toBe("waiting");
    await settled();
    expect(most()).toBe(1);
    expect(pictures().map(batch => batch.length)).toEqual([1, 2, 4, 8, 8, 8, 1]);
    expect(known("p31")).toEqual({ id: "p31", name: "P31", avatar: picture("p31"), version: "1" });
  });

  it("asks a slow line for one picture at a time", async () => {
    const { profiles, ids, pictures } = channel(6, { carries: 900 });
    await profiles.load(ids);
    await settled();
    expect(pictures().map(batch => batch.length)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("reads what was wanted last first", async () => {
    const { profiles, ids, pictures } = channel(12, { carries: 900 });
    await profiles.load(ids.slice(0, 6));
    expect(pictures()).toEqual([["p0"]]);
    await profiles.load(ids.slice(10));
    await settled();
    expect(pictures().slice(0, 3)).toEqual([["p0"], ["p10"], ["p11"]]);
  });

  it("drops people who left the view before they were asked for, unless the room still wants them", async () => {
    const { profiles, ids, pictures } = channel(8, { carries: 900 }), view = new AbortController();
    await profiles.load(["p7"]);
    await profiles.load(ids, view.signal);
    expect(pictures()).toEqual([["p7"]]);
    view.abort();
    await settled();
    expect(pictures()).toEqual([["p7"]]);
    const later = new AbortController();
    await profiles.load(["p1", "p2", "p3"], later.signal);
    await profiles.load(["p2"]);
    later.abort();
    await settled();
    expect(pictures().flat()).toEqual(["p7", "p1", "p2"]);
  });

  it("keeps a current picture when a later list leaves it out, and drops one the person removed", async () => {
    const { profiles, asked, known, rename } = channel(2);
    await profiles.load(["p0", "p1"]);
    await settled();
    await profiles.query({});
    expect(asked.at(-1)).toEqual({ omitAvatars: true });
    expect(known("p0")).toMatchObject({ avatar: picture("p0") });
    expect(known("p0")!.avatarUnread).toBeUndefined();
    rename("p0", { version: "2", avatar: null });
    const before = asked.length;
    await profiles.load(["p0"]);
    await settled();
    expect(known("p0")).toMatchObject({ version: "2", avatar: null });
    expect(asked).toHaveLength(before + 1);
  });

  it("takes an older channel's whole answer without asking twice", async () => {
    const { profiles, ids, asked, known } = channel(3, { older: true });
    await profiles.load(ids);
    await settled();
    expect(asked).toHaveLength(1);
    expect(known("p2")).toMatchObject({ avatar: picture("p2") });
  });

  it("does not ask again by itself for a picture it could not read, and goes on with the others", async () => {
    const { profiles, ids, asked, known } = channel(4, { lost: new Set(["p0"]) });
    await profiles.load(ids);
    await settled();
    expect(known("p0")).toMatchObject({ avatar: null, avatarUnread: "failed" });
    expect(known("p3")).toMatchObject({ avatar: picture("p3") });
    const before = asked.length;
    await profiles.load(ids);
    await settled();
    expect(asked).toHaveLength(before);
  });

  it("retries a failed picture when its row returns, not on an unrelated render or directory refresh", async () => {
    const lost = new Set(["p0"]);
    const { profiles, current, known, pictures } = channel(2, { lost, carries: 900 });
    const { root } = mountReactDOM();
    function Rows({ ids }: { ids?: string[] }) {
      useProfileAvatars(ids, current(), profiles.load);
      return null;
    }
    const show = async (ids?: string[]) => {
      await act(() => root.render(createElement(Rows, { ids })));
      await settled();
    };
    try {
      await profiles.query({});
      await show(["p0"]);
      expect(known("p0")?.avatarUnread).toBe("failed");
      await profiles.query({});
      await show(["p0", "p1"]);
      await show(["p0", "p1"]);
      expect(pictures()).toEqual([["p0"], ["p1"]]);
      await show(["p1"]);
      await show(["p1", "p0"]);
      await show(["p0"]);
      expect(pictures()).toEqual([["p0"], ["p1"], ["p0"]]);
      await show();
      lost.clear();
      await show(["p0"]);
      expect(known("p0")?.avatar).toBe(picture("p0"));
      expect(pictures()).toHaveLength(4);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("drops a reappearing portrait that leaves again before its turn", async () => {
    const lost = new Set(["p0"]);
    const { profiles, pictures, known } = channel(3, { lost, carries: 900 });
    await profiles.load(["p0"]);
    await settled();
    lost.clear();
    await profiles.load(["p1", "p2"]);
    const view = new AbortController();
    await profiles.load(["p0"], view.signal);
    view.abort();
    await settled();
    expect(pictures()).toEqual([["p0"], ["p1"], ["p2"]]);
    expect(known("p2")?.avatar).toBe(picture("p2"));
    await profiles.load(["p0"], new AbortController().signal);
    await settled();
    expect(known("p0")?.avatar).toBe(picture("p0"));
  });

  it("reads names alone where no picture is shown", async () => {
    const { profiles, ids, pictures } = channel(3);
    await profiles.names(ids);
    await settled();
    expect(pictures()).toEqual([]);
  });

  it("keeps a queued picture wanted by either of two independent views", async () => {
    const { profiles, pictures, known } = channel(2, { carries: 900 });
    const people = new AbortController(), mentions = new AbortController();
    await profiles.load(["p0"]);
    await profiles.load(["p1"], people.signal);
    await profiles.load(["p1"], mentions.signal);
    mentions.abort();
    await settled();
    expect(pictures()).toEqual([["p0"], ["p1"]]);
    expect(known("p1")?.avatar).toBe(picture("p1"));
  });

  it("does not strand a new picture when an already cancelled view finishes in the same turn", async () => {
    const { profiles, pictures, known } = channel(2);
    await profiles.names(["p0", "p1"]);
    const view = new AbortController();
    const dismissed = profiles.load(["p0"], view.signal);
    view.abort();
    await Promise.all([dismissed, profiles.load(["p1"])]);
    await settled();
    expect(pictures()).toEqual([["p1"]]);
    expect(known("p1")?.avatar).toBe(picture("p1"));
  });

  it("a late old picture cannot mark a newer version as a failed download", async () => {
    const { profiles, pictures, known, rename } = channel(1, { carries: 900 });
    await profiles.load(["p0"]);
    // The pending picture request captured the first record. An independent
    // directory update now advertises a new version of that person's picture.
    rename("p0", { version: "2", avatar: picture("new") });
    await profiles.load(["p0"]);
    expect(known("p0")).toMatchObject({ version: "2", avatarUnread: "waiting" });
    await settled();
    expect(known("p0")).toMatchObject({ version: "2", avatar: picture("new") });
    expect(pictures()).toEqual([["p0"], ["p0"]]);
  });

  it("keeps a newer offline directory record over a late picture, even without a summary", async () => {
    const { profiles, known, offline, rename } = channel(1, { carries: 900 });
    offline("p0");
    await profiles.load(["p0"]);
    rename("p0", { version: "2", avatar: null });
    await profiles.query({});
    await settled();
    expect(known("p0")).toMatchObject({ version: "2", avatar: null });
  });

  it("a new connection can retry a portrait after a failed read and a directory refresh", async () => {
    const lost = new Set(["p0"]);
    const { profiles, known, pictures, disconnect, reconnect } = channel(1, { lost });
    await profiles.load(["p0"]);
    await settled();
    await profiles.query({});
    expect(known("p0")?.avatarUnread).toBe("failed");
    disconnect();
    lost.clear();
    reconnect();
    await profiles.load(["p0"]);
    await settled();
    expect(pictures()).toEqual([["p0"], ["p0"]]);
    expect(known("p0")?.avatar).toBe(picture("p0"));
  });

  it("disconnect abandons queued pictures before a fresh Welcome", async () => {
    const { profiles, pictures, known, disconnect } = channel(4, { carries: 900 });
    await profiles.load(["p0", "p1", "p2", "p3"]);
    disconnect();
    await settled();
    expect(pictures()).toEqual([["p0"]]);
    expect(known("p2")?.avatarUnread).not.toBe("failed");
  });
});
