import { act, createElement } from "react";
import { expect, test, vi } from "vitest";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../src/client/channel/types";
import { useRoomSources } from "../src/client/pages/room-workspace/use-room-sources";
import { useSourceActions } from "../src/client/pages/room-workspace/use-source-actions";
import { followedPage } from "./fixtures/followed-page";
import { mountReactDOM } from "./fixtures/react-dom";
import { useKeyedSettingsAction } from "../src/client/ui/use-settings-action";

test("picture feedback follows live publications across room views and reconnects", async () => {
  const { root } = mountReactDOM();
  let action!: ReturnType<typeof useKeyedSettingsAction>;
  function Page(props: { owner: string; rows?: { id: string }[]; room: string }) {
    action = useKeyedSettingsAction(props.owner, props.rows);
    return null;
  }
  const render = (ids: string[], room = "a", owner = "connected") => act(() => {
    root.render(createElement(Page, { owner, room, rows: ids.map(id => ({ id })) }));
  });
  const fail = async () => { throw new Error("picture_failed"); };
  try {
    const ids = Array.from({ length: 16 }, (_, index) => String(index));
    await act(() => root.render(createElement(Page, { owner: "page", room: "a" })));
    await act(() => action.run("sourceA", fail, "A"));
    await act(() => root.render(createElement(Page, { owner: "page", room: "b" })));
    await act(() => action.run("sourceB", fail));
    const stop = vi.fn(fail);
    await act(() => action.run("sourceA", stop, "renamed"));
    const feedback = action.errors.get("sourceA")!;
    expect(feedback).toMatchObject({ code: "picture_failed", label: "renamed" });
    await act(() => feedback.retry());
    expect(stop).toHaveBeenCalledTimes(2);
    expect([...action.errors.keys()].sort()).toEqual(["sourceA", "sourceB"]);
    await act(() => action.run("sourceB", async () => {}));
    expect([...action.errors.keys()]).toEqual(["sourceA"]);
    await act(() => action.clearError("sourceA"));
    expect(action.errors.size).toBe(0);
    await render(ids);
    await act(async () => { await Promise.all(ids.map(id => action.run(id, fail))); });
    await render(ids, "b");
    expect(action.errors.size).toBe(16);
    await render([]);
    expect(action.errors.size).toBe(0);
    await render(["live"]);
    let reject!: (error: Error) => void;
    let pending!: Promise<void>;
    await act(() => {
      pending = action.run("live", () => new Promise((_, rejectWork) => { reject = rejectWork; }));
    });
    await render([]);
    await act(async () => { reject(new Error("late")); await pending; });
    expect(action.errors.size).toBe(0);
    await render(["live"]);
    await act(() => action.run("live", fail));
    await render(["live"], "b", "reconnected");
    expect(action.errors.size).toBe(0);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

async function withShareStarts(check: (page: {
  session(id: string): Promise<void>;
  start(room: string, target: SourceTarget, operation: () => Promise<void>, source?: string): Promise<void>;
  failures(): Map<string, string>;
}) => Promise<void>) {
  const { root } = mountReactDOM();
  let actions!: ReturnType<typeof useSourceActions>;
  const sources = { publications: [], watches: [], mine: [] } as unknown as Parameters<typeof useSourceActions>[1];
  function Page({ session }: { session: string }) {
    actions = useSourceActions({} as ChannelController, sources, {
      session, connected: true, titles: new Map(), nameOfRoom: id => id,
    });
    return null;
  }
  const session = async (id: string) => { await act(() => root.render(createElement(Page, { session: id }))); };
  try {
    await session("first");
    await check({
      session,
      async start(room, target, operation, source = "picker:0") {
        await act(async () => { actions.shareAction(room, target).run(target, operation, source, "Screen"); });
      },
      failures: () => new Map(Array.from(actions.shareActions.errors, ([key, error]) => [key, error.code])),
    });
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
}

const add = (): SourceTarget => ({ kind: "add", id: crypto.randomUUID() });
const failedStart = async () => { throw new Error("capture_failed"); };

test("a new share retries the room's failed start without erasing a switch or a different room", () =>
  withShareStarts(async ({ start, failures }) => {
    const other = add(), otherSource = add(), switching: SourceTarget = { kind: "screen", id: crypto.randomUUID() };
    await start("b", other, failedStart);
    await start("a", otherSource, failedStart, "display:1");
    await start("a", switching, failedStart);
    const independent = new Map([
      [sourceActionKey("b", other), "capture_failed"],
      [sourceActionKey("a", otherSource), "capture_failed"],
      [sourceActionKey("a", switching), "capture_failed"],
    ]);
    for (const target of [add(), add(), add()]) {
      await start("a", target, failedStart);
      expect(failures()).toEqual(new Map(independent).set(sourceActionKey("a", target), "capture_failed"));
    }
    const beforeCancel = failures();
    await start("a", add(), async () => { throw new DOMException("Cancelled", "AbortError"); });
    expect(failures()).toEqual(beforeCancel);
    await start("a", add(), async () => {});
    expect(failures()).toEqual(independent);
  }));

test("an earlier success cannot dismiss a concurrent rejection for the same picker", () =>
  withShareStarts(async ({ start, failures }) => {
    await start("a", add(), failedStart);
    let settle!: () => void;
    await start("a", add(), () => new Promise<void>(resolve => { settle = resolve; }));
    const later = add();
    await start("a", later, failedStart);
    await act(async () => { settle(); });
    expect(failures()).toEqual(new Map([[sourceActionKey("a", later), "capture_failed"]]));
  }));

test.each([true, false])("concurrent starts retain both failures regardless of finish order (first finishes last: %s)", firstLate =>
  withShareStarts(async ({ session, start, failures }) => {
    const first = add(), second = add();
    let reject!: (error: Error) => void;
    const pending = () => new Promise<void>((_, fail) => { reject = fail; });
    const late = firstLate ? first : second, early = firstLate ? second : first;
    let finish!: (error: Error) => void;
    const otherPending = () => new Promise<void>((_, fail) => { finish = fail; });
    await start("a", first, firstLate ? pending : otherPending);
    await start("a", second, firstLate ? otherPending : pending);
    await act(async () => { finish(new Error("capture_failed")); });
    await act(async () => { reject(new Error("unsupported_encoding_execution")); });
    expect(failures()).toEqual(new Map([
      [sourceActionKey("a", late), "unsupported_encoding_execution"],
      [sourceActionKey("a", early), "capture_failed"],
    ]));

    await start("a", add(), pending);
    await session("second");
    expect(failures().size).toBe(0);
    const current = add();
    await start("a", current, failedStart);
    await act(async () => { reject(new Error("capture_failed")); });
    expect(failures()).toEqual(new Map([[sourceActionKey("a", current), "capture_failed"]]));
  }));

async function withSourcePage(check: (page: ReturnType<typeof mountSourcePage>) => Promise<void>) {
  const page = mountSourcePage();
  try { await check(page); } finally { await page.close(); }
}

function mountSourcePage() {
  const { root } = mountReactDOM();
  const { show, following } = followedPage();
  const leaveWatch = vi.fn(async (id: string) => { following.leave(id, "room"); }), unwatch = vi.fn(async (id: string) => { following.leave(id, "room"); });
  const watch = { source: { kind: "website" }, playback: {}, viewers: [] };
  const screen = { source: { kind: "screen" }, kind: "screen", audience: [], title: null };
  let sources!: ReturnType<typeof useRoomSources>, actions!: ReturnType<typeof useSourceActions>;
  function Page({ channel }: { channel: ChannelController }) {
    sources = useRoomSources(channel, "room", "full");
    actions = useSourceActions(channel, sources, { session: "viewer", connected: true, titles: new Map(), nameOfRoom: id => id });
    return null;
  }
  type Kind = "watch" | "screen";
  const render = (id = "", { kind = "watch", joined = false, readable = true, predecessor, roomId = "room", userId = "host" }: {
    kind?: Kind; joined?: boolean; readable?: boolean; predecessor?: { id: string; kind: Kind }; roomId?: string; userId?: string;
  } = {}) => {
    const rooms = ["room", "elsewhere"].map(id => ({ id, name: id, available: true, can: readable ? ["read"] : [] }));
    const source = { id, roomId, userId, predecessor, sessionId: id === "A" ? "old" : "new", ...(kind === "watch" ? watch : screen) };
    const channel = show({
      sessionId: "viewer", ownedScreens: new Set(), profiles: new Map(), shareTargets: () => [], clearScreenPreviewFailure() {},
      pending: new Set(), receiveStage: () => undefined, leaveWatch, unwatch,
      state: { channel: { id: "site", rooms }, users: [], pairs: [],
        publications: id && kind === "screen" ? [source] : [], subscriptions: joined && kind === "screen" ? [id] : [],
        watchActivities: id && kind === "watch" ? [source] : [], watchSubscriptions: joined && kind === "watch" ? [{ id, mode: "peer" }] : [] },
    } as unknown as ChannelController);
    return act(() => root.render(createElement(Page, { channel })));
  };
  const cards = () => sources.activeSources.map(s => s.id);
  return {
    render, cards, leaveWatch, unwatch,
    get sources() { return sources; },
    dismiss: (id: string) => act(async () => { actions.closeWaiting(sources.waitingSources.find(source => source.id === id)!); }),
    async close() { await act(() => root.unmount()); vi.unstubAllGlobals(); },
  };
}

test.each(["joined", "other room", "other user", "wrong kind"] as const)(
  "a watch returns after its host changes session (%s)", scenario => withSourcePage(async page => {
    await page.render("A", { joined: true });
    expect(page.sources.activeWatches.map(w => w.id)).toEqual(["A"]);
    await page.render();
    expect(page.sources.waitingSources.map(w => w.id)).toEqual(["A"]);
    const next = { predecessor: { id: "A", kind: scenario === "wrong kind" ? "screen" : "watch" },
      roomId: scenario === "other room" ? "elsewhere" : "room", userId: scenario === "other user" ? "guest" : "host" } as const;
    await page.render("B", next);
    await page.render("B", { ...next, joined: true });
    expect(page.sources.activeWatches.map(w => w.id)).toEqual(["B"]);
    expect(page.cards()).toEqual(scenario === "joined" ? ["B"] : ["B", "A"]);
    expect(page.leaveWatch).not.toHaveBeenCalled();
  }));

test.each(["watch", "screen"] as const)(
  "a waiting source changes kind (from a %s)", prior => withSourcePage(async page => {
    await page.render("A", { kind: prior, joined: true });
    await page.render();
    expect(page.cards()).toEqual(["A"]);
    const next = { kind: prior === "watch" ? "screen" : "watch", predecessor: { id: "A", kind: prior } } as const;
    for (const joined of [false, true]) {
      await page.render("B", { ...next, joined });
      expect(page.cards()).toEqual(["B"]);
      expect(page.sources.waitingSources).toEqual([]);
    }
  }));

test.each(["later successor", "chained successor", "close pending"] as const)(
  "an unconfirmed watch disappears before its successor (%s)", scenario => withSourcePage(async page => {
    await page.render("A", { joined: true });
    if (scenario !== "chained successor") {
      await page.render();
      expect(page.cards()).toEqual(["A"]);
    }
    await page.render("B", { predecessor: { kind: "watch", id: "A" } });
    expect(page.cards()).toEqual(["B"]);
    await page.render();
    expect(page.cards()).toEqual(["A"]);
    if (scenario === "close pending") {
      await page.dismiss("A");
      expect(page.leaveWatch).toHaveBeenCalledExactlyOnceWith("A");
    } else {
      await page.render("C", { predecessor: { kind: "watch", id: scenario === "chained successor" ? "B" : "A" } });
      expect(page.cards()).toEqual(["C"]);
    }
  }));

test.each(["closed", "closed screen", "lost read"] as const)(
  "a waiting source leaves the stage (%s)", scenario => withSourcePage(async page => {
    const kind = scenario === "closed screen" ? "screen" : "watch";
    await page.render("A", { kind, joined: true });
    await page.render();
    expect(page.cards()).toEqual(["A"]);
    if (scenario === "lost read") await page.render("", { readable: false });
    else {
      await page.dismiss("A");
      expect(page[kind === "watch" ? "leaveWatch" : "unwatch"]).toHaveBeenCalledExactlyOnceWith("A");
      await page.render("B", { kind, predecessor: { kind, id: "A" } });
    }
    expect(page.cards()).toEqual([]);
  }));
