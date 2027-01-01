import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { observeRoomSwipe } from "../src/client/pages/room-workspace/room-swipe";
import { useWorkspaceClickGuard, useWorkspaceLayout, type WorkspaceLayout } from "../src/client/pages/room-workspace/use-workspace-layout";
import { useSourceFocus } from "../src/client/pages/room-workspace/use-source-focus";
import { useTurnedTheater } from "../src/client/pages/room-workspace/use-turned-theater";
import { closeLayer, openLayerNames, openLayers } from "../src/client/ui/layer-history";
import { mountReactDOM } from "./fixtures/react-dom";

it("a removed room action consumes only its own native multi-click sequence", async () => {
  const { root } = mountReactDOM();
  let guard!: ReturnType<typeof useWorkspaceClickGuard>;
  function Harness() { guard = useWorkspaceClickGuard(); return null; }
  const event = (type: string, detail: number, movesAway = false, ownerDocument = document) => {
    const preventDefault = vi.fn(), stopPropagation = vi.fn();
    const result = guard({ type, detail, target: { ownerDocument, closest: (selector: string) => movesAway && selector === "button[data-moves-away]" ? { ownerDocument } : null },
      preventDefault, stopPropagation } as unknown as Parameters<typeof guard>[0]);
    expect(preventDefault).toHaveBeenCalledTimes(result ? 1 : 0);
    expect(stopPropagation).toHaveBeenCalledTimes(result ? 1 : 0);
    return result;
  };
  try {
    await act(() => root.render(createElement(Harness)));
    expect(event("click", 1, true)).toBe(false);
    for (const type of ["mousedown", "mouseup", "click", "dblclick"]) expect(event(type, 2)).toBe(true);
    expect(event("click", 3, true)).toBe(true);
    expect(event("click", 3, false, {} as Document)).toBe(false);
    expect(event("mousedown", 1)).toBe(false);
    expect(event("click", 1)).toBe(false);
    expect(event("dblclick", 2)).toBe(false);
    expect(event("click", 1, true)).toBe(false);
    expect(event("click", 0, true)).toBe(false);
    expect(event("click", 2)).toBe(false);
  } finally { await act(() => root.unmount()); }
});

class Surface {
  constructor(readonly selector = "", readonly parentElement: Surface | null = null) {}
  closest(selectors: string): Surface | null {
    return selectors.split(/,\s*/).includes(this.selector) ? this : this.parentElement?.closest(selectors) ?? null;
  }
}

it("keeps voice focus in the room window after joining and leaving, unless the person starts writing", async () => {
  const { root } = mountReactDOM();
  class OpenerElement extends Surface {}
  class WindowElement extends Surface {}
  vi.stubGlobal("HTMLElement", OpenerElement);
  vi.stubGlobal("Element", OpenerElement);
  // Only the detached window is drawing frames. Its controls may have been adopted from the page.
  vi.stubGlobal("requestAnimationFrame", () => 1);
  let changed: (() => void) | undefined, frame: (() => void) | undefined;
  vi.stubGlobal("MutationObserver", class {
    constructor(private notify: () => void) {}
    observe() { changed = this.notify; }
    disconnect() { changed = undefined; }
  });
  const view = { Element: WindowElement, HTMLElement: WindowElement,
    requestAnimationFrame(callback: () => void) { frame = callback; return 1; },
    cancelAnimationFrame() { frame = undefined; } };
  const body = new Surface("body");
  const page = Object.assign(new EventTarget(), { defaultView: view, body, activeElement: body, querySelector: () => null });
  const button = (realm: typeof Surface, group: string, name: string) => {
    const place = new Surface(group);
    Object.assign(place, { matches: (selector: string) => place.closest(selector) === place });
    const control = new realm(name, place);
    return Object.assign(control, { matches: () => false, checkVisibility: () => true, tabIndex: 0,
      contains: (target: Surface) => target === control || target.parentElement === control,
      focus: () => { page.activeElement = control; } });
  };
  const join = button(WindowElement, ".c3-voice-entry", "join");
  const mic = button(OpenerElement, ".c3-voice-dock-rooms", "mic");
  const leave = button(OpenerElement, ".c3-voice-dock-rooms", "leave"), editor = new WindowElement("textarea");
  let next = mic;
  const shell = { ownerDocument: page, contains: () => true, querySelectorAll: () => [next] };
  function Room() { useSourceFocus(shell as unknown as HTMLElement); return null; }
  function event(type: string, target: Surface) {
    page.dispatchEvent(Object.defineProperty(new Event(type), "target", { value: target }));
  }
  function replace(control: Surface, replacement: typeof mic, editing = false) {
    page.activeElement = control;
    event("focusin", control);
    // Pressing the focused button or its icon does not cause another focusin.
    event("pointerdown", control === join ? new WindowElement("svg", control) : control);
    page.activeElement = body;
    next = replacement;
    changed?.();
    if (editing) page.activeElement = editor;
    frame?.();
    frame = undefined;
  }
  try {
    await act(() => root.render(createElement(Room)));
    replace(join, mic);
    expect(page.activeElement.selector).toBe("mic");
    replace(leave, join);
    expect(page.activeElement.selector).toBe("join");
    replace(join, mic, true);
    expect(page.activeElement.selector).toBe("textarea");
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

const finger = (clientX: number, clientY = 200, identifier = 1) => ({ clientX, clientY, identifier });

function fixture(scale = 1, below = false) {
  const view = { Element: Surface, innerWidth: 400, innerHeight: 800, visualViewport: { scale }, getComputedStyle: (node: Surface) => node };
  const panel = new EventTarget();
  const shell = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: view },
    querySelector: (selector: string) => selector === "#c3-companion" ? panel : null,
    hasAttribute: (attribute: string) => below && attribute === "data-panel-below",
  });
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
  const move = (...touches: ReturnType<typeof finger>[]) => {
    const event = Object.assign(new Event("touchmove", { cancelable: true }), { touches });
    Object.defineProperty(event, "timeStamp", { value: 100 });
    panel.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { start, end, move, cancel: () => fire("touchcancel", shell, 100, []), swipe, stop };
}

it("a right flick inside a drawer consumes only the drawer's Back entry", () => {
  const { start, move, end, cancel, swipe, stop } = fixture();
  const panel = new Surface("#c3-companion");
  start(panel, finger(75));
  expect(move(finger(95))).toBe(true);
  end(finger(290));
  expect(swipe).toHaveBeenCalledExactlyOnceWith({ from: "panel", toward: "right" });
  expect(move(finger(300))).toBe(false);
  start(panel, finger(75));
  cancel();
  expect(move(finger(140))).toBe(false);
  start(panel, finger(75));
  stop();
  expect(move(finger(140))).toBe(false);
});

it("leaves edge navigation, vertical scroll, pinch, fields and sideways lists to the browser", () => {
  const { start, move, end, swipe, stop } = fixture();
  const panel = new Surface("#c3-companion");
  start(panel, finger(15));
  expect(move(finger(110))).toBe(false);
  start(panel, finger(75));
  expect(move(finger(80, 240))).toBe(false);
  expect(move(finger(290, 240))).toBe(false);
  end(finger(290, 240));
  start(panel, finger(75));
  expect(move(finger(110), finger(120, 200, 2))).toBe(false);
  end(finger(290));
  expect(swipe).not.toHaveBeenCalled();
  for (const node of [new Surface("input", panel),
    Object.assign(new Surface("nav", panel), { scrollWidth: 600, clientWidth: 300, overflowX: "auto" })]) {
    start(node, finger(75));
    expect(move(finger(290))).toBe(false);
  }
  stop();
  const below = fixture(1, true);
  below.start(panel, finger(75));
  expect(below.move(finger(290))).toBe(false);
  below.stop();
});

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
    workspace = useWorkspaceLayout({
      layout, onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 0, unread: false, theaterVisible: false, sessionId: "session",
    });
    return null;
  }
  try {
    await act(() => root.render(createElement(PhoneRoom)));
    await act(() => workspace.actions.openPanel("people"));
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
    expect(workspace.companion.displayed).toBe("none");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("opening chat for a mention keeps focus in the composer after the people tab", async () => {
  const { root, container } = mountReactDOM();
  Object.assign(container, { clientWidth: 390, clientHeight: 844 });
  const focus = vi.fn();
  Object.assign(document, { querySelector: (selector: string) =>
    selector === "#c3-companion [aria-selected=true]" ? { focus } : null });
  let workspace!: WorkspaceLayout;
  function PhoneRoom() {
    workspace = useWorkspaceLayout({
      layout: "minimal", onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 0, unread: false, theaterVisible: false, sessionId: "session",
    });
    return null;
  }
  try {
    await act(() => root.render(createElement(PhoneRoom)));
    await act(() => workspace.actions.openPanel("people"));
    expect(focus).toHaveBeenCalledOnce();
    // The conversation handles the mention and focuses its field before the drawer effect runs.
    const field = new Surface("textarea", new Surface("#c3-chat-panel", new Surface("#c3-companion")));
    Object.assign(document, { activeElement: field });
    await act(() => workspace.actions.openPanel("chat"));
    expect(workspace.companion.displayed).toBe("chat");
    expect(focus).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("a reloaded phone keeps the drawers its history entry names while the channel is on its way", async () => {
  const { root, container } = mountReactDOM();
  Object.assign(container, { clientWidth: 400, clientHeight: 800 });
  Object.assign(document, { querySelector: () => null });
  vi.stubGlobal("history", { state: { piikRoomLayers: ["people", "rooms", ""] } });
  let workspace!: WorkspaceLayout;
  function PhoneRoom({ loaded }: { loaded: boolean }) {
    workspace = useWorkspaceLayout({
      layout: "full", onLayoutChange() {}, identity: "me", roomId: loaded ? "garden" : "", overview: !loaded, loaded,
      readable: loaded, pictureCount: 0, unread: false, theaterVisible: false, sessionId: "session",
    });
    return null;
  }
  try {
    for (const loaded of [false, true]) {
      await act(() => root.render(createElement(PhoneRoom, { loaded })));
      expect(openLayerNames(document)).toEqual(["people", "rooms"]);
      expect(workspace.roomList.open).toBe(true);
    }
    await act(() => workspace.actions.toggleRoomList());
    expect(workspace.companion.displayed).toBe("people");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["people", "chat"])("Back dismisses the restored %s drawer before the channel loads", async page => {
  const { root, container } = mountReactDOM();
  Object.assign(container, { clientWidth: 400, clientHeight: 800 });
  Object.assign(document, { querySelector: () => null });
  vi.stubGlobal("history", { state: { piikRoomLayers: [page] } });
  function Workspace({ loaded }: { loaded: boolean }) {
    useWorkspaceLayout({
      layout: "minimal", onLayoutChange() {}, identity: "me", roomId: loaded ? "garden" : "", overview: !loaded, loaded,
      readable: loaded, pictureCount: 0, unread: false, theaterVisible: false, sessionId: "session",
    });
    return null;
  }
  try {
    await act(() => root.render(createElement(Workspace, { loaded: false })));
    expect(openLayerNames(document)).toEqual([page]);
    await act(() => closeLayer(openLayers(document, true).next().value!));
    expect(openLayerNames(document)).toEqual([]);
    await act(() => root.render(createElement(Workspace, { loaded: true })));
    expect(openLayerNames(document)).toEqual([]);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("the channel home has its own people panel, at every width and after a reload", async () => {
  const { root, container } = mountReactDOM();
  Object.assign(container, { clientWidth: 1366, clientHeight: 800 });
  Object.assign(document, { querySelector: () => null });
  vi.stubGlobal("history", { state: null });
  let workspace!: WorkspaceLayout;
  function Workspace({ roomId = "", layout = "full", loaded = true, joining = false }: {
    roomId?: string; layout?: "full" | "minimal"; loaded?: boolean; joining?: boolean;
  }) {
    workspace = useWorkspaceLayout({
      layout, onLayoutChange() {}, identity: "me", roomId, overview: !roomId, loaded, joining,
      readable: !!roomId, pictureCount: 0, unread: false, theaterVisible: false, sessionId: "session",
    });
    return null;
  }
  const show = (props: Parameters<typeof Workspace>[0]) => act(() => root.render(createElement(Workspace, props)));
  try {
    await show({ loaded: false });
    expect(workspace.companion.displayed).toBe("none");
    await show({ joining: true });
    expect(workspace.companion.displayed).toBe("none");
    await act(() => workspace.actions.togglePanel());
    expect(workspace.companion.displayed).toBe("people");
    await act(() => workspace.actions.closePanel());
    await show({});
    expect(workspace.companion.displayed).toBe("people");
    expect(workspace.companion.tabs).toEqual(["people"]);
    await show({ layout: "minimal" });
    expect(workspace.companion.displayed).toBe("none");
    // Closing it lasts through a visit to a room, whose panel is a choice of its own.
    await show({});
    await act(() => workspace.actions.closePanel());
    await show({ roomId: "garden" });
    await act(() => workspace.actions.openPanel("people"));
    await show({});
    expect(workspace.companion.displayed).toBe("none");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }

  const phone = mountReactDOM();
  Object.assign(phone.container, { clientWidth: 400, clientHeight: 800 });
  Object.assign(document, { querySelector: () => null });
  vi.stubGlobal("history", { state: { piikRoomLayers: ["people", ""] } });
  const visit = (props: Parameters<typeof Workspace>[0]) => act(() => phone.root.render(createElement(Workspace, props)));
  try {
    await visit({ loaded: false });
    await visit({});
    expect(workspace.companion.displayed).toBe("people");
    // The drawer ends with the page it covered.
    await visit({ roomId: "garden" });
    expect(workspace.companion.displayed).toBe("none");
    await visit({});
    expect(workspace.companion.displayed).toBe("none");
  } finally {
    await act(() => phone.root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["people", "chat"])("a pending invitation never restores the %s drawer over the entry form", async panel => {
  const { root, container } = mountReactDOM();
  Object.assign(container, { clientWidth: 390, clientHeight: 844 });
  Object.assign(document, { querySelector: () => null });
  vi.stubGlobal("history", { state: { piikRoomLayers: [panel] } });
  let workspace!: WorkspaceLayout;
  function Entry({ joining }: { joining: boolean }) {
    workspace = useWorkspaceLayout({
      layout: "minimal", onLayoutChange() {}, identity: "me", roomId: joining ? "" : "garden", overview: joining,
      loaded: true, joining, readable: !joining, pictureCount: 0, unread: false,
      theaterVisible: false, sessionId: "session",
    });
    return null;
  }
  try {
    await act(() => root.render(createElement(Entry, { joining: true })));
    expect(workspace.companion.displayed).toBe("none");
    expect(openLayerNames(document)).toEqual([]);
    await act(() => root.render(createElement(Entry, { joining: false })));
    expect(workspace.companion.displayed).toBe("none");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

function mountResizableRoom(width: number, height: number) {
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(container, { clientWidth: width, clientHeight: height });
  let measure!: () => void;
  Object.assign(window, { ResizeObserver: class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  } });
  Object.assign(document, { defaultView: window });
  const resize = (offsetWidth: number, offsetHeight: number) => act(() => {
    Object.assign(container.getElementsByTagName("main")[0]!, { offsetWidth, offsetHeight });
    measure();
  });
  return { root, container, dispatch, resize };
}

it("keeps automatic chat over a picture through keyboard resizing and phone rotation", async () => {
  const { root, container, dispatch, resize } = mountResizableRoom(390, 844);
  Object.assign(document, { querySelector: () => null });
  let workspace!: WorkspaceLayout;
  function PhoneRoom() {
    workspace = useWorkspaceLayout({
      layout: "full", onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 1, unread: false, theaterVisible: false, sessionId: "session",
    });
    return createElement("main", workspace.shell, createElement("textarea"));
  }
  try {
    await act(() => root.render(createElement(PhoneRoom)));
    const input = Object.assign(container.getElementsByTagName("textarea")[0]!, {
      matches: () => true, attachEvent() {}, detachEvent() {},
    });
    expect(workspace.shell["data-panel-below"]).toBe(true);
    // The list hides the chat below the picture, so the chat's button brings it back instead of closing it unseen.
    await act(() => workspace.actions.toggleRoomList());
    expect(workspace.companion).toMatchObject({ displayed: "chat", expanded: false });
    await act(() => workspace.actions.togglePanel());
    expect(workspace.roomList.open).toBe(false);
    expect(workspace.companion).toMatchObject({ displayed: "chat", expanded: true });
    await act(() => workspace.actions.setCompanion("auto"));
    await resize(390, 390);
    expect(workspace.companion.shown).toBe(false);
    await resize(390, 844);
    await act(() => dispatch("focusin", input));
    await resize(390, 390);
    expect(workspace.companion.coversRoom).toBe(true);
    expect(workspace.companion.conversationHidden).toBe(false);
    await resize(844, 390);
    expect(workspace.companion.coversRoom).toBe(false);
    expect(workspace.companion.displayed).toBe("chat");
    await resize(390, 844);
    expect(workspace.shell["data-panel-below"]).toBe(true);
    await resize(390, 320);
    expect(workspace.companion.displayed).toBe("chat");
    await act(() => dispatch("focusout", input));
    expect(workspace.companion.shown).toBe(false);
    await resize(390, 844);
    expect(workspace.companion.tabs).toEqual(["chat", "people"]);
    await act(() => workspace.actions.closePanel());
    await resize(390, 320);
    await resize(390, 844);
    expect(workspace.companion.shown).toBe(false);
    expect(openLayerNames(document)).toEqual([]);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the open panel mounted and leaves the editor focused across the phone breakpoint", async () => {
  const { root, container, resize } = mountResizableRoom(390, 844);
  const focus = vi.fn();
  const rendered: string[] = [];
  Object.assign(document, { querySelector: () => ({ focus }) });
  let workspace!: WorkspaceLayout;
  function Room() {
    workspace = useWorkspaceLayout({
      layout: "full", onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 1, unread: false, theaterVisible: false, sessionId: "session",
    });
    rendered.push(workspace.companion.displayed);
    return createElement("main", workspace.shell, createElement("input"));
  }
  try {
    await act(() => root.render(createElement(Room)));
    await act(() => workspace.actions.openPanel("people"));
    expect(focus).toHaveBeenCalledOnce();
    focus.mockClear();
    rendered.length = 0;
    const shell = container.getElementsByTagName("main")[0]!;
    Object.defineProperty(document, "activeElement", { configurable: true, value: shell.getElementsByTagName("input")[0] });
    for (const width of [1120, 390]) {
      await resize(width, 844);
      expect(openLayerNames(document)).toEqual(width === 390 ? ["people"] : []);
      expect(new Set(rendered)).toEqual(new Set(["people"]));
      expect(focus).not.toHaveBeenCalled();
    }
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the active companion control or editor when the panel changes form", async () => {
  const { root, container, resize } = mountResizableRoom(390, 844);
  const tab = { focus: vi.fn() };
  const focusSearch = vi.fn();
  Object.assign(document, {
    body: container,
    querySelector: () => tab,
    getElementById: (id: string) => id === "c3-chat-search-toggle" ? { focus: focusSearch } : null,
  });
  let workspace!: WorkspaceLayout;
  function Room() {
    workspace = useWorkspaceLayout({
      layout: "full", onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 1, unread: false, theaterVisible: false, sessionId: "session",
    });
    return createElement("main", workspace.shell,
      createElement("div", { ref: workspace.companion.head, key: workspace.shell["data-sidebars"] },
        createElement("button", { id: "c3-chat-search-toggle", "aria-expanded": false })),
      createElement("input"));
  }
  try {
    await act(() => root.render(createElement(Room)));
    await act(() => workspace.actions.openPanel("chat"));
    tab.focus.mockClear();
    const shell = container.getElementsByTagName("main")[0]!;
    // Removing the focused header drops focus on the document before the new tools mount.
    const head = shell.getElementsByTagName("div")[0]!;
    const search = head.getElementsByTagName("button")[0]!;
    Object.assign(head, { contains: (element: unknown) => element === search });
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => head.parentNode ? search : container });
    await resize(1120, 844);
    expect(focusSearch).toHaveBeenCalledOnce();
    Object.defineProperty(document, "activeElement", { value: shell.getElementsByTagName("input")[0] });
    await resize(390, 844);
    expect(tab.focus).not.toHaveBeenCalled();
    expect(focusSearch).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps a Minimal pin for wide windows and uses the drawer while the room list cannot dock", async () => {
  const { root, resize } = mountResizableRoom(1264, 700);
  Object.assign(window, { HTMLElement: class {} });
  Object.assign(document, { querySelector: () => null });
  let workspace!: WorkspaceLayout;
  function Room({ layout }: { layout: "minimal" | "full" }) {
    workspace = useWorkspaceLayout({
      layout, onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 1, unread: false, theaterVisible: false, sessionId: "session",
    });
    return createElement("main", workspace.shell);
  }
  const show = (layout: "minimal" | "full") => act(() => root.render(createElement(Room, { layout })));
  const toggle = () => act(() => workspace.actions.toggleRoomList());
  try {
    await show("minimal");
    await toggle();
    await act(() => workspace.actions.openPanel("chat"));
    expect(workspace.roomList.open).toBe(true);
    await resize(600, 700);
    expect(workspace.roomList.open).toBe(false);
    await resize(601, 700);
    expect(workspace.roomList.hidden).toBe(true);
    expect(workspace.companion.displayed).toBe("chat");
    await toggle();
    expect(workspace.roomList.scrim).toBe(true);
    expect(openLayerNames(document)).toEqual(["rooms"]);
    await toggle();
    expect(workspace.roomList.hidden).toBe(true);
    await resize(899, 700);
    expect(workspace.roomList.open).toBe(false);
    await resize(900, 700);
    expect(workspace.roomList.open).toBe(true);
    expect(workspace.roomList.coversRoom).toBe(false);
    await toggle();
    await resize(390, 844);
    await toggle();
    await resize(840, 700);
    expect(workspace.roomList.scrim).toBe(true);
    await toggle();
    expect(workspace.companion.displayed).toBe("chat");
    await resize(1264, 625);
    expect(workspace.roomList.open).toBe(false);
    await toggle();
    await show("full");
    await show("minimal");
    expect(workspace.roomList.open).toBe(false);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("moves the full layout's personal dock to the bottom bar below the short-window height threshold", async () => {
  const { root, resize } = mountResizableRoom(840, 390);
  let workspace!: WorkspaceLayout;
  function LandscapeFullRoom() {
    workspace = useWorkspaceLayout({
      layout: "full", onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 1, unread: false, theaterVisible: false, sessionId: "session",
    });
    return createElement("main", workspace.shell);
  }
  try {
    await act(() => root.render(createElement(LandscapeFullRoom)));
    expect(workspace.shell["data-personal-bar"]).toBe(true);
    expect(workspace.shell["data-minimal"]).toBeUndefined();
    expect(workspace.shell["data-sidebars"]).toBe("rail");
    expect(workspace.form.bar).toBe(true);
    expect(workspace.form.minimal).toBe(false);

    await resize(840, 519);
    expect(workspace.shell["data-personal-bar"]).toBe(true);
    await resize(840, 520);
    expect(workspace.shell["data-personal-bar"]).toBeUndefined();
    expect(workspace.form.bar).toBe(false);
    await resize(840, 580);
    expect(workspace.shell["data-personal-bar"]).toBeUndefined();
    expect(workspace.shell["data-sidebars"]).toBe("rail");
    expect(workspace.form.bar).toBe(false);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("the toggle that marks unread chat opens chat, whichever page the panel last showed", async () => {
  const { root } = mountResizableRoom(1360, 860);
  Object.assign(document, { querySelector: () => null });
  let workspace!: WorkspaceLayout;
  function Room({ unread }: { unread: boolean }) {
    workspace = useWorkspaceLayout({
      layout: "minimal", onLayoutChange() {}, identity: "me", roomId: "unread-room", overview: false, loaded: true,
      readable: true, pictureCount: 1, unread, theaterVisible: false, sessionId: "session",
    });
    return createElement("main", workspace.shell);
  }
  try {
    await act(() => root.render(createElement(Room, { unread: false })));
    await act(() => workspace.actions.openPanel("people"));
    await act(() => workspace.actions.togglePanel());
    await act(() => workspace.actions.togglePanel());
    expect(workspace.companion.displayed).toBe("people");
    await act(() => workspace.actions.togglePanel());
    await act(() => root.render(createElement(Room, { unread: true })));
    await act(() => workspace.actions.togglePanel());
    expect(workspace.companion.displayed).toBe("chat");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("theater opens with the picture alone, and its panel closes before it and ends with it", async () => {
  const { root } = mountResizableRoom(1360, 860);
  Object.assign(document, { querySelector: () => null });
  let workspace!: WorkspaceLayout;
  function Room({ theater }: { theater: boolean }) {
    workspace = useWorkspaceLayout({
      layout: "full", onLayoutChange() {}, identity: "me", roomId: "garden", overview: false, loaded: true,
      readable: true, pictureCount: 1, unread: false, theaterVisible: theater, sessionId: "session",
    });
    return createElement("main", workspace.shell);
  }
  const show = (theater: boolean) => act(() => root.render(createElement(Room, { theater })));
  try {
    await show(false);
    await act(() => workspace.actions.openPanel("people"));
    await show(true);
    expect(workspace.companion.shown).toBe(false);
    await act(() => workspace.actions.openPanel("chat"));
    expect(workspace.companion.displayed).toBe("chat");
    await act(() => closeLayer(openLayers(document).next().value!));
    expect(workspace.companion.shown).toBe(false);
    await act(() => workspace.actions.openPanel("chat"));
    await show(false);
    expect(workspace.companion.displayed).toBe("people");
    await show(true);
    expect(workspace.companion.shown).toBe(false);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("turning a phone on its side gives the picture the window, and never takes over a message or another screen", async () => {
  const { root } = mountReactDOM();
  const orientation = Object.assign(new EventTarget(), { type: "portrait-primary" });
  const screen = { width: 390, height: 844, orientation };
  Object.assign(window, { screen, matchMedia: () => ({ matches: true }) });
  Object.assign(document, { defaultView: window });
  const setTheater = vi.fn();
  function Room({ picture }: { picture: string | null }) { useTurnedTheater(picture, setTheater); return null; }
  const turn = (type: string) => { orientation.type = type; orientation.dispatchEvent(new Event("change")); };
  const writing = (matches: boolean) =>
    Object.defineProperty(document, "activeElement", { configurable: true, value: { matches: () => matches } });
  try {
    writing(false);
    await act(() => root.render(createElement(Room, { picture: "film" })));
    turn("portrait-secondary");
    expect(setTheater).not.toHaveBeenCalled();
    turn("landscape-primary");
    expect(setTheater).toHaveBeenLastCalledWith("film");
    // A manual exit must survive turning the phone to the opposite side.
    setTheater.mockClear();
    turn("landscape-secondary");
    expect(setTheater).not.toHaveBeenCalled();
    turn("portrait-primary");
    expect(setTheater).toHaveBeenLastCalledWith(null);
    setTheater.mockClear();
    writing(true);
    turn("landscape-primary");
    await act(() => root.render(createElement(Room, { picture: null })));
    writing(false);
    turn("landscape-secondary");
    expect(setTheater).not.toHaveBeenCalled();
    await act(() => root.unmount());
    // A touch computer's window has the same pointer and a larger screen.
    screen.width = 1366; screen.height = 768;
    const again = mountReactDOM();
    Object.assign(window, { screen, matchMedia: () => ({ matches: true }) });
    Object.assign(document, { defaultView: window });
    writing(false);
    await act(() => again.root.render(createElement(Room, { picture: "film" })));
    turn("landscape-primary");
    expect(setTheater).not.toHaveBeenCalled();
    await act(() => again.root.unmount());
  } finally { vi.unstubAllGlobals(); }
});
