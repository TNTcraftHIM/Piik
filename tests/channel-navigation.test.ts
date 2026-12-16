import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { parseRoomLink, rememberRoom, roomHash, selectedRoom } from "../src/client/channel/navigation";
import { useChannel } from "../src/client/channel/use-channel";
import { useRoomPane } from "../src/client/channel/use-room-pane";
import { reloadFromRoomLayer, useLayer, useLayerHistory } from "../src/client/ui/layer-history";

const { session, cleanups } = vi.hoisted(() => ({
  session: { start: vi.fn(), close: vi.fn(), acceptInvitation: vi.fn(), getSnapshot: () => ({}), subscribe: vi.fn(), refreshReadMarkers: vi.fn() },
  cleanups: [] as Array<() => void>,
}));

// Run the hook's real event handlers without introducing a DOM renderer dependency.
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: vi.fn(initial => [initial === null ? null : session, vi.fn()]),
  useRef: (current: unknown) => ({ current }),
  useContext: () => null,
  useCallback: (callback: unknown) => callback,
  useEffectEvent: (callback: unknown) => callback,
  useSyncExternalStore: () => session.getSnapshot(),
  useLayoutEffect: (effect: () => (() => void) | undefined) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  },
  useEffect: (effect: () => (() => void) | undefined) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  },
}));

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals(); vi.clearAllMocks();
});

test("a pasted invitation on this channel adopts only the room, invite and layout", () => {
  const here = new URL("https://friends.example/");
  const hash = roomHash("10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002");
  expect(parseRoomLink(`  ${here}?lang=en#${hash}&other=value  `, here)).toEqual({ hash });
  expect(parseRoomLink(`${here}#${hash}&l=m&owner=other`, here)).toEqual({ hash: `${hash}&l=m` });
  expect(parseRoomLink(`${here}#${hash}&l=other`, here)).toEqual({ hash });
  expect(parseRoomLink(`${here}#room=study`, here)).toEqual({ hash: "room=study" });
  expect(parseRoomLink(`${here}#room=study&invite=original`, here)).toEqual({ hash: "room=study&invite=original" });
  for (const link of [`${here}#${hash.slice(0, -1)}`, "study", "#invite=alone"]) expect(parseRoomLink(link, here)).toBe("invalid");
});

test("an omitted scheme keeps this channel even on HTTP and defaults to HTTPS for other destinations", () => {
  const hash = "r=ABEiM0RVRneImaq7zN3u_w&i=_-7M3ZmISrutzv4BI0VniQ&l=m";
  for (const current of ["https://friends.example/", "http://friends.example/", "http://127.0.0.1:8080/piik/", "http://[::1]:443/"]) {
    const here = new URL(current);
    expect(parseRoomLink(`  ${here.host}${here.pathname}#${hash}  `, here)).toEqual({ hash });
  }
  const here = new URL("http://friends.example/");
  for (const address of ["friends.example:8080/", "other.example/", "friends.example/another/", "https://friends.example/"]) {
    const parsed = parseRoomLink(address + "?debug=1#" + hash + "&owner=discard", here);
    expect(parsed !== "invalid" && parsed.destination?.href).toBe("https://" + address.replace(/^https:\/\//, "") + "#" + hash);
  }
  expect(parseRoomLink("friends.example", here)).toEqual({ hash: "" });
  for (const link of ["friends.example/#invite=alone", "/path#room=study", "#room=study",
    "user:pass@friends.example/#room=study", "ftp://friends.example/#room=study", "000 123"]) {
    expect(parseRoomLink(link, here)).toBe("invalid");
  }
});

test("bare channel addresses open the home without turning codes or damaged invitations into destinations", () => {
  const here = new URL("https://friends.example/");
  expect(parseRoomLink(here.href, here)).toEqual({ hash: "" });
  for (const address of ["demo.piik.tv", "https://demo.piik.tv/"]) {
    const parsed = parseRoomLink(address, here);
    expect(parsed !== "invalid" && parsed.destination?.href).toBe("https://demo.piik.tv/");
  }
  for (const value of ["123", "123456", "1234567", "000-123", "demo.piik.tv/#i=bad", "demo.piik.tv/?room=bad", "demo.piik.tv/#"]) {
    expect(parseRoomLink(value, here)).toBe("invalid");
  }
});

test("a different channel requires a destination and keeps only the invitation fragment", () => {
  const here = new URL("https://friends.example/");
  for (const address of ["https://other.example:8443/", "https://friends.example/another/"]) {
    for (const hash of ["room=study", "room=study&invite=original&l=m", "r=ABEiM0RVRneImaq7zN3u_w&i=_-7M3ZmISrutzv4BI0VniQ&l=m"]) {
      const target = parseRoomLink(address + "?piik-app-port=1&debug=1#" + hash + "&owner=discard&launch=discard&piik-app=1", here);
      expect(target !== "invalid" && target.destination?.href).toBe(address + "#" + hash);
    }
  }
  for (const link of ["javascript:alert(1)#room=study", "file:///tmp/#room=study", "https://user:pass@other.example/#room=study",
    "https://other.example/#invite=alone", "https://other.example/#r=bad", "https://other.example/#room=study&invite="]) {
    expect(parseRoomLink(link, here)).toBe("invalid");
  }
});

test("a diagnostic reload clears the overlay marker and keeps the selected room and other page state", () => {
  const page = { piikChannelRoom: "room-1", piikRoomPane: "people", scrollTop: 48 };
  const replaceState = vi.fn(), reload = vi.fn();
  vi.stubGlobal("history", { state: { ...page, piikRoomLayer: true }, replaceState });
  vi.stubGlobal("location", { reload });
  reloadFromRoomLayer("/?debug=1");
  expect(replaceState).toHaveBeenCalledWith(page, "", "/?debug=1");
  expect(replaceState).toHaveBeenCalledBefore(reload);
});

function roomHistory() {
  const entries: Record<string, unknown>[] = [{ piikChannelRoom: "garden" }];
  let index = 0;
  const doc = new EventTarget(), view = Object.assign(new EventTarget(), { document: doc });
  vi.stubGlobal("window", view);
  vi.stubGlobal("document", Object.assign(doc, { defaultView: view }));
  vi.stubGlobal("location", new URL("https://friends.example/"));
  const pushState = vi.fn((entry: Record<string, unknown>) => {
    entries.splice(++index, entries.length, entry);
  });
  const pending: number[] = [];
  const go = (delta: number) => { pending.push(delta); };
  vi.stubGlobal("history", {
    get state() { return entries[index]; }, pushState,
    replaceState(entry: Record<string, unknown>, _: string, url?: string) {
      entries[index] = entry;
      if (url) location.href = url;
    },
    go, back: () => go(-1), forward: () => go(1),
  });
  const settle = async () => {
    await Promise.resolve();
    while (pending.length) {
      index += pending.shift()!;
      expect(entries[index]).toBeDefined();
      view.dispatchEvent(new Event("popstate"));
      await Promise.resolve();
    }
  };
  const restore = vi.fn();
  vi.mocked(useState).mockReturnValueOnce(["room", vi.fn()]);
  const { navigate } = useRoomPane(restore);
  return { navigate, restore, pushState, settle, position: () => index,
    back: async () => { history.back(); await settle(); } };
}

test("the phone's room panel keeps one Back entry across tab changes", async () => {
  const room = roomHistory();
  room.navigate("chat");
  room.navigate("people");
  room.navigate("connections");
  expect(history.state).toEqual({ piikRoomPane: "connections", piikChannelRoom: "garden" });
  room.navigate("people");
  expect(history.state.piikRoomPane).toBe("people");
  expect(room.pushState).toHaveBeenCalledOnce();
  await room.back();
  expect(room.position()).toBe(0);
  expect(history.state).toEqual({ piikChannelRoom: "garden" });
});

function openRoomLayer() {
  const close = vi.fn(() => remove());
  useLayer(true, close, true);
  const remove = cleanups.pop()!;
  return close;
}

test("Back dismisses language, Header More and theater above the same pane without adding history", async () => {
  const room = roomHistory();
  room.navigate("people");
  const theater = openRoomLayer(), header = openRoomLayer(), language = openRoomLayer(), hint = vi.fn();
  useLayer(true, hint);
  await room.settle();
  room.pushState.mockClear();
  await room.back();
  expect(language).toHaveBeenCalledOnce();
  expect(header).not.toHaveBeenCalled();
  await room.back();
  expect(header).toHaveBeenCalledOnce();
  expect(theater).not.toHaveBeenCalled();
  await room.back();
  expect(theater).toHaveBeenCalledOnce();
  expect(hint).not.toHaveBeenCalled();
  expect(history.state).toEqual({ piikRoomPane: "people", piikChannelRoom: "garden" });
  expect(room.pushState).not.toHaveBeenCalled();
});

test.each(["ordinary", "direct"])("Back from a second page preserves the picker and then the room (%s)", async mode => {
  const room = roomHistory();
  const picker = openRoomLayer();
  if (mode === "ordinary") await room.settle();
  const page = openRoomLayer();
  await room.settle();
  room.pushState.mockClear();
  await room.back();
  expect(page).toHaveBeenCalledOnce();
  expect(picker).not.toHaveBeenCalled();
  await room.back();
  expect(picker).toHaveBeenCalledOnce();
  expect(room.position()).toBe(0);
  expect(room.pushState).not.toHaveBeenCalled();
});

test("a refused dismissal restores the dialog's entry without closing its parent", async () => {
  const room = roomHistory();
  const parent = openRoomLayer();
  let open = true;
  const dialog = Object.assign(new EventTarget(), {
    localName: "dialog", ownerDocument: document, isConnected: true, matches: () => open, close: () => { open = false; },
  });
  dialog.addEventListener("cancel", event => event.preventDefault(), { once: true });
  useLayerHistory({ current: dialog as unknown as HTMLElement }, true);
  await room.settle();
  room.pushState.mockClear();
  await room.back();
  expect(open).toBe(true);
  expect(room.position()).toBe(2);
  await room.back();
  expect(open).toBe(false);
  expect(parent).not.toHaveBeenCalled();
  expect(room.pushState).not.toHaveBeenCalled();
});

test("hiding a picker and its page together leaves the underlying layer for Back", async () => {
  const room = roomHistory();
  const theater = openRoomLayer(), picker = openRoomLayer(), page = openRoomLayer();
  await room.settle();
  page();
  picker();
  await room.settle();
  expect(room.position()).toBe(1);
  expect(theater).not.toHaveBeenCalled();
  await room.back();
  expect(theater).toHaveBeenCalledOnce();
  expect(room.position()).toBe(0);
});

test("Forward through a dismissed layer keeps moving through history without reopening it", async () => {
  const room = roomHistory();
  room.navigate("rooms");
  openRoomLayer();
  await room.settle();
  await room.back();
  room.pushState.mockClear();
  history.forward();
  await room.settle();
  expect(room.position()).toBe(2);
  expect(history.state).toEqual({ piikChannelRoom: "garden", piikRoomPane: "rooms" });
  expect(room.pushState).not.toHaveBeenCalled();
});

test("a room switch finishes a pending dismissal before closing the sidebar", async () => {
  const room = roomHistory();
  room.navigate("rooms");
  const picker = openRoomLayer(), page = openRoomLayer();
  await room.settle();
  page();
  await Promise.resolve();
  room.navigate("room", "studio");
  await room.settle();
  expect(picker).toHaveBeenCalledOnce();
  expect(room.position()).toBe(0);
  expect(history.state).toEqual({ piikChannelRoom: "studio" });
});

test("selecting a room retires both layers and the rooms pane", async () => {
  const room = roomHistory();
  room.navigate("rooms");
  const picker = openRoomLayer(), page = openRoomLayer();
  await room.settle();
  page();
  picker();
  room.navigate("room", "studio");
  await room.settle();
  expect(room.position()).toBe(0);
  expect(room.restore).toHaveBeenLastCalledWith("studio");
  expect(history.state).toEqual({ piikChannelRoom: "studio" });
});

test("a persisted page return restarts the retired session and cleanup removes that listener", () => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  const shown = (persisted: boolean) => Object.assign(new Event("pageshow"), { persisted });
  useChannel();
  expect(session.start).toHaveBeenCalledOnce();
  window.dispatchEvent(shown(false));
  expect(session.start).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("pagehide"));
  expect(session.close).toHaveBeenCalledOnce();
  window.dispatchEvent(shown(true));
  expect(session.start).toHaveBeenCalledTimes(2);
  for (const cleanup of cleanups.splice(0)) cleanup();
  window.dispatchEvent(shown(true));
  expect(session.start).toHaveBeenCalledTimes(2);
});

test("hash invitation admission cannot replay an older room after navigation", async () => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("location", new URL("https://channel.test/#room=original"));
  let admitFirst!: (room: string) => void;
  const first = new Promise<string>(resolve => { admitFirst = resolve; });
  session.acceptInvitation.mockReturnValueOnce(first).mockResolvedValueOnce("second");
  useChannel();
  location.hash = "room=first&invite=first-key";
  window.dispatchEvent(new Event("hashchange"));
  location.hash = "room=second";
  window.dispatchEvent(new Event("hashchange"));
  expect(session.acceptInvitation).toHaveBeenCalledTimes(2);
  admitFirst("first"); await first;
  expect(new URLSearchParams(location.hash.slice(1)).get("room")).toBe("second");
});

test("a compact link restores the full room ID and keeps its invitation only in that room", () => {
  const room = "00112233-4455-4677-8899-aabbccddeeff";
  const hash = "#r=ABEiM0RVRneImaq7zN3u_w&i=_-7M3ZmISrutzv4BI0VniQ&l=m";
  const location = new URL("https://channel.test/" + hash);
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { state: null, replaceState: (_state: unknown, _title: string, url: URL) => { location.href = url.href; } });
  expect(selectedRoom()).toBe(room);
  rememberRoom(room);
  expect(location.hash).toBe(hash);
  rememberRoom("another");
  expect(location.hash).toBe("#room=another");
  rememberRoom(room);
  expect(location.hash).toBe("#r=ABEiM0RVRneImaq7zN3u_w");
});

test("a room switch writes an address for the selected room and discards the previous room invite", () => {
  const location = new URL("https://channel.test/?debug=1#room=first&invite=old-key&owner=owner-key&launch=launch-key&piik-app=1");
  const page = { piikChannelRoom: "remembered", piikRoomPane: "chat" };
  const entry = { state: page };
  const replaceState = vi.fn((state, _title, url) => { entry.state = state; location.href = String(url); });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", Object.assign(entry, { replaceState }));
  expect(selectedRoom()).toBe("first");
  rememberRoom("first");
  expect(new URLSearchParams(location.hash.slice(1)).get("invite")).toBe("old-key");
  rememberRoom("second room");
  expect(location.href).toBe("https://channel.test/?debug=1#room=second+room&owner=owner-key&launch=launch-key&piik-app=1");
  expect(history.state).toEqual({ ...page, piikChannelRoom: "second room" });
  expect(selectedRoom()).toBe("second room");
  rememberRoom("");
  expect(location.href).toBe("https://channel.test/?debug=1#owner=owner-key&launch=launch-key&piik-app=1");
  expect(selectedRoom()).toBe("");
});

test("a roomless address can restore an older history entry's room", () => {
  vi.stubGlobal("location", new URL("https://channel.test/"));
  vi.stubGlobal("history", { state: { piikChannelRoom: "remembered" } });
  expect(selectedRoom()).toBe("remembered");
});
