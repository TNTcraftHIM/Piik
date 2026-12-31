import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { RoomChatOverlay, RoomChatOverlaySettings, RoomChatToggle } from "../src/client/components/living/RoomChatOverlay";
import { RoomInteractionSession } from "../src/client/lib/room-interactions";
import { readRoomPreferences } from "../src/client/lib/room-preferences";

// React decides at import whether the page reports input events.
vi.stubGlobal("document", { oninput: null, createElement: () => ({ style: {} }) });
vi.stubGlobal("window", { document });
const { mountReactDOM } = await import("./fixtures/react-dom");
vi.unstubAllGlobals();

it("keeps one on-screen chat choice for every room and drops the messages in flight when it is turned off", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const stored = new Map<string, string>();
  Object.assign(window, { localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) } });
  const sessions = ["first", "second"].map(() => {
    const session = new RoomInteractionSession(() => true);
    session.authenticated("self_peer_1234");
    session.receive({ type: "room-interactions-ready", serverTime: Date.now() });
    return session;
  });
  const say = (id: string) => act(() => sessions.forEach(session => session.receive({ type: "room-interaction", id, occurredAt: Date.now(),
    sender: { peerId: "other_peer_1234", displayName: "Other" }, payload: { kind: "chat", text: id } })));
  const flying = () => sessions.map(session => session.getSnapshot().overlayMessages.map(message => message.id));
  const rooms = () => Array.from(container.getElementsByTagName("section"));
  const toggle = (room: number) => act(() => dispatch("click", rooms()[room].getElementsByTagName("button")[0]));
  const slide = (room: number, setting: number, value: string) => act(() => dispatch("change",
    Object.assign(rooms()[room].getElementsByTagName("input")[setting], { type: "range", value })));
  const shown = () => rooms().map(room => Array.from(room.getElementsByTagName("output"), output => output.textContent));
  try {
    await act(() => root.render(sessions.map((session, room) => createElement("section", { key: room },
      createElement(RoomChatToggle), createElement(RoomChatOverlaySettings), createElement(RoomChatOverlay, { session, visible: true })))));
    await say("off");
    expect(flying()).toEqual([[], []]);
    await toggle(0);
    await say("on");
    expect(flying()).toEqual([["on"], ["on"]]);
    await slide(0, 0, "130");
    await slide(1, 2, "80");
    expect(shown()).toEqual([["130%", "100%", "80%"], ["130%", "100%", "80%"]]);
    expect(readRoomPreferences()).toMatchObject({ overlayEnabled: true, overlayAppearance: { scale: 1.3, opacity: 1, speed: .8 } });
    expect(flying()).toEqual([["on"], ["on"]]);
    await toggle(1);
    expect(flying()).toEqual([[], []]);
  } finally {
    await act(() => root.unmount());
    sessions.forEach(session => session.close());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
