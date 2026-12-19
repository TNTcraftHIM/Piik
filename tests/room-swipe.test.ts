import { act, createElement, useState } from "react";
import { expect, it, vi } from "vitest";
import type { useRoomPane } from "../src/client/channel/use-room-pane";
import { observeRoomSwipe } from "../src/client/pages/room-workspace/room-swipe";
import { useWorkspaceLayout, type WorkspaceLayout } from "../src/client/pages/room-workspace/use-workspace-layout";
import { mountReactDOM } from "./fixtures/react-dom";

class Surface {
  constructor(readonly selector = "", readonly parentElement: Surface | null = null) {}
  closest(selectors: string): Surface | null {
    return selectors.split(/,\s*/).includes(this.selector) ? this : this.parentElement?.closest(selectors) ?? null;
  }
}

const finger = (clientX: number, clientY = 200, identifier = 1) => ({ clientX, clientY, identifier });

function fixture(scale = 1) {
  const view = { Element: Surface, innerWidth: 400, innerHeight: 800, visualViewport: { scale }, getComputedStyle: (node: Surface) => node };
  const shell = Object.assign(new EventTarget(), { ownerDocument: { defaultView: view } });
  const swipe = vi.fn();
  const stop = observeRoomSwipe(shell as unknown as HTMLElement, swipe);
  // Node's EventTarget has no bubbling. Deliver a descendant's touch at the shell.
  function fire(type: string, target: object, time: number, touches: ReturnType<typeof finger>[], changedTouches: typeof touches = []) {
    const event = Object.assign(new Event(type, { cancelable: true }), { touches, changedTouches });
    Object.defineProperties(event, { target: { value: target }, timeStamp: { value: time } });
    expect(shell.dispatchEvent(event)).toBe(true);
  }
  const start = (target: object, ...touches: ReturnType<typeof finger>[]) => fire("touchstart", target, 0, touches);
  const end = (touch = finger(280), time = 200) => fire("touchend", shell, time, [], [touch]);
  return { start, end, cancel: () => fire("touchcancel", shell, 100, []), swipe, stop };
}

it("leaves a zoomed page to one-finger panning", () => {
  const { start, end, swipe, stop } = fixture(2);
  start(new Surface(), finger(200));
  end();
  expect(swipe).not.toHaveBeenCalled();
  stop();
});

it("reports the starting pane and direction, including touches on text", () => {
  const { start, end, swipe, stop } = fixture();
  start(new Surface(), finger(200));
  end();
  start({ parentElement: new Surface("span", new Surface("#c3-room-list")) }, finger(200));
  end(finger(120));
  start(new Surface("#c3-companion"), finger(200));
  end();
  expect(swipe.mock.calls).toEqual([
    [{ from: "room", toward: "right" }], [{ from: "rooms", toward: "left" }], [{ from: "panel", toward: "right" }],
  ]);
  stop();
});

it("abandons cancelled and multi-finger gestures and detaches during a swipe", () => {
  const { start, end, cancel, swipe, stop } = fixture();
  const room = new Surface();
  start(room, finger(200)); cancel(); end();
  start(room, finger(200)); start(room, finger(200), finger(220, 200, 2)); end();
  start(room, finger(200)); end(finger(280, 200, 2));
  start(room, finger(200)); stop(); end();
  start(room, finger(200)); end();
  expect(swipe).not.toHaveBeenCalled();
});

it("leaves system edges, slow drags, short touches and vertical scrolling alone", () => {
  const { start, end, swipe, stop } = fixture();
  const room = new Surface();
  for (const x of [10, 390]) { start(room, finger(x)); end(finger(200)); }
  start(room, finger(200, 790)); end(finger(280, 790));
  start(room, finger(200)); end(finger(280), 800);
  start(room, finger(200)); end(finger(230));
  start(room, finger(200)); end(finger(280, 300));
  expect(swipe).not.toHaveBeenCalled();
  stop();
});

it("leaves controls, remote input and horizontally scrolling ancestors in charge", () => {
  const { start, end, swipe, stop } = fixture();
  for (const selector of ["input", "textarea", "select", "[contenteditable]", "[draggable=true]", "[popover]", "dialog", ".c3-monitor"]) {
    start(new Surface("span", new Surface(selector)), finger(200));
    end();
  }
  const list = Object.assign(new Surface(), { clientWidth: 300, scrollWidth: 500, overflowX: "auto" });
  start(new Surface("span", list), finger(200)); end();
  expect(swipe).not.toHaveBeenCalled();
  list.scrollWidth = list.clientWidth;
  start(new Surface("span", list), finger(200)); end();
  expect(swipe).toHaveBeenCalledOnce();
  stop();
});

it.each(["minimal", "full"] as const)("only dismissing the list restores the covered panel in %s", async layout => {
  const { root, container } = mountReactDOM();
  Object.assign(container, { clientWidth: 400, clientHeight: 800 });
  Object.assign(document, { querySelector: () => null });
  let workspace!: WorkspaceLayout;
  function PhoneRoom() {
    const [pane, navigate] = useState<ReturnType<typeof useRoomPane>["pane"]>("people");
    workspace = useWorkspaceLayout({
      layout, onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 0, roomToolOpen: false, theaterVisible: false, sessionId: "session",
      pane: { pane, navigate, layerOpen: false },
    });
    return null;
  }
  try {
    await act(() => root.render(createElement(PhoneRoom)));
    await act(() => workspace.actions.toggleRoomList());
    expect(workspace.roomList.open).toBe(true);
    await act(() => workspace.actions.toggleRoomList());
    expect(workspace.companion.displayed).toBe("people");
    await act(() => workspace.actions.toggleRoomList());
    // Selecting the current room requests chat before the list finishes closing.
    await act(() => workspace.actions.setCompanion("chat"));
    await act(() => workspace.actions.toggleRoomList());
    expect(workspace.companion.conversationHidden).toBe(false);
    if (layout === "minimal") {
      expect(workspace.companion.displayed).toBe("chat");
      await act(() => workspace.actions.closePanel());
    }
    expect(workspace.shell["data-pane"]).toBe("room");
    expect(workspace.companion.displayed).toBe("none");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps automatic chat over a picture through keyboard resizing and phone rotation", async () => {
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(container, { clientWidth: 390, clientHeight: 844 });
  let measure!: () => void;
  Object.assign(document, { defaultView: { ...window, ResizeObserver: class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  } } });
  let workspace!: WorkspaceLayout;
  const navigate = vi.fn();
  function PhoneRoom() {
    workspace = useWorkspaceLayout({
      layout: "full", onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 1, roomToolOpen: false, theaterVisible: false, sessionId: "session",
      pane: { pane: "room", navigate, layerOpen: false },
    });
    return createElement("main", workspace.shell, createElement("textarea"));
  }
  try {
    await act(() => root.render(createElement(PhoneRoom)));
    const shell = container.getElementsByTagName("main")[0]!;
    const input = Object.assign(container.getElementsByTagName("textarea")[0]!, {
      matches: () => true, attachEvent() {}, detachEvent() {},
    });
    const resize = (height: number, width = 390) => act(() => {
      Object.assign(shell, { offsetWidth: width, offsetHeight: height });
      measure();
    });
    expect(workspace.shell["data-panel-below"]).toBe(true);
    await resize(390);
    expect(workspace.companion.shown).toBe(false);
    await resize(844);
    await act(() => dispatch("focusin", input));
    await resize(390);
    expect(workspace.companion.coversRoom).toBe(true);
    expect(workspace.companion.conversationHidden).toBe(false);
    await resize(390, 844);
    expect(workspace.companion.coversRoom).toBe(false);
    expect(workspace.companion.displayed).toBe("chat");
    await resize(844);
    expect(workspace.shell["data-panel-below"]).toBe(true);
    await resize(320);
    expect(workspace.companion.displayed).toBe("chat");
    await act(() => dispatch("focusout", input));
    expect(workspace.companion.shown).toBe(false);
    await resize(844);
    await act(() => workspace.actions.closePanel());
    await resize(320);
    await resize(844);
    expect(workspace.companion.shown).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
