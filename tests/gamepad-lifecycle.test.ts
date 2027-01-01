import { DOMImplementation } from "@xmldom/xmldom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RemoteControl } from "../src/client/components/living/RemoteControl";

const button = vi.hoisted(() => vi.fn((_props: { title: string; onClick(): void }) => null));
vi.mock("../src/client/components/living/primitives", () => ({ Btn: button, Pill: () => null }));
const keyboard = vi.hoisted(() => vi.fn((_props: { touch: boolean; onSurfaceChange(owner: Document): void }) => null));
vi.mock("../src/client/components/living/RemoteKeyboard", () => ({ RemoteKeyboard: keyboard }));

function remoteControl(owner = Object.assign(new EventTarget(), { navigator: {} }), capabilities = ["coPlay"]) {
  const events = new EventTarget();
  const page = Object.assign(new DOMImplementation().createDocument("http://www.w3.org/1999/xhtml", "div"), {
    defaultView: owner, hidden: false, hasFocus: () => true, dispatchEvent: events.dispatchEvent.bind(events),
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  const container = page.documentElement!;
  Object.assign(container, { addEventListener: vi.fn() });
  Object.assign(owner, { document: page, HTMLIFrameElement: class {} });
  vi.stubGlobal("window", owner);
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", owner.navigator);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const video = Object.assign(new EventTarget(), { ownerDocument: page, paused: false, ended: false });
  const sent: { type: string; intent?: string; grant?: string }[] = [];
  const channel = Object.assign(new EventTarget(), { readyState: "open", bufferedAmount: 0,
    send: (message: string) => sent.push(JSON.parse(message)) });
  const grant = "1".repeat(64);
  const hostState = async (state: "ready" | "active" | "suspended", intent?: string) => {
    await act(async () => {
      channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
        state, platform: "windows", mode: "ask", capabilities,
        ...(intent && { intent, grant }),
      }) }));
    });
  };
  const root = createRoot(container as unknown as HTMLElement);
  button.mockClear();
  keyboard.mockClear();
  const click = (title: string) => act(async () => button.mock.calls.findLast(([props]) => props.title === title)![0].onClick());
  const request = async () => {
    await act(async () => root.render(createElement(RemoteControl, { available: true,
      channel: channel as unknown as RTCDataChannel, videoRef: { current: video as unknown as HTMLVideoElement } })));
    await hostState("ready");
    await click("remote.request");
    return sent.find(message => message.type === "request")!.intent!;
  };
  const dispose = async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); };
  return { page, video, sent, grant, hostState, request, click, dispose };
}

it("keeps a suspended grant's gamepad attached through focus recovery and removes it on unplug", async () => {
  let frame: FrameRequestCallback | undefined;
  const pad = { index: 0, connected: true, mapping: "standard", buttons: [], axes: [1, 0, 0, 0] };
  const owner = Object.assign(new EventTarget(), {
    navigator: { getGamepads: () => pad.connected ? [pad] : [] },
    requestAnimationFrame: (next: FrameRequestCallback) => { frame = next; return 1; },
    cancelAnimationFrame: () => { frame = undefined; },
  });
  const control = remoteControl(owner, ["coPlay", "gamepad"]);
  const { sent, grant, hostState } = control;
  try {
    const intent = await control.request();
    await hostState("active", intent);
    await act(async () => frame!(100));
    expect(sent.at(-1)).toMatchObject({ type: "gamepad", grant });

    sent.length = 0;
    await hostState("suspended", intent);
    expect(sent.map(message => message.type)).not.toContain("gamepad-stop");
    expect(frame).toBeUndefined();
    await hostState("active", intent);
    await act(async () => frame!(200));
    expect(sent.at(-1)).toMatchObject({ type: "gamepad", grant });

    await hostState("suspended", intent);
    sent.length = 0;
    pad.connected = false;
    await act(async () => {
      owner.dispatchEvent(Object.assign(new Event("gamepaddisconnected"), { gamepad: pad }));
    });
    expect(sent.filter(message => message.type === "gamepad-stop")).toEqual([{ type: "gamepad-stop", grant }]);
  } finally { await control.dispose(); }
});

it.each([
  ["enterpictureinpicture", {}],
  ["webkitpresentationmodechanged", { webkitPresentationMode: "picture-in-picture" }],
  ["webkitbeginfullscreen", { webkitDisplayingFullscreen: true }],
] as const)("cancels a pending request on %s in the video's own document", async (event, presentation) => {
  const control = remoteControl();
  const { video, sent } = control;
  const pictureDocument = { pictureInPictureElement: null as EventTarget | null };
  Object.assign(video, { ownerDocument: pictureDocument });
  try {
    const intent = await control.request();
    if (event === "enterpictureinpicture") pictureDocument.pictureInPictureElement = video;
    Object.assign(video, presentation);
    await act(async () => video.dispatchEvent(new Event(event)));
    expect(sent.at(-1)).toEqual({ type: "release", intent });
    expect(button.mock.calls.map(([props]) => props)).toContainEqual(expect.objectContaining({ title: "remote.inlineRequired", disabled: true }));
  } finally { await control.dispose(); }
});

it("releases a grant approved while its only input document is already hidden", async () => {
  const control = remoteControl();
  try {
    const intent = await control.request();
    control.page.hidden = true;
    await control.hostState("active", intent);
    expect(control.sent.slice(-2)).toEqual([{ type: "reset", grant: control.grant }, { type: "release", intent }]);
  } finally { await control.dispose(); }
});

it("exits game mouse when the Host suspends control while retaining the grant", async () => {
  const control = remoteControl();
  const { page, video, hostState, sent } = control;
  const create = page.createElement.bind(page);
  vi.spyOn(page, "createElement").mockImplementation(name => Object.assign(create(name), {
    focus() {}, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({}),
  }));
  const exitPointerLock = vi.fn(() => Object.assign(page, { pointerLockElement: null }));
  Object.assign(page, { pointerLockElement: null, exitPointerLock });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.assign(video, { parentElement: page.documentElement, style: {} });
  try {
    const intent = await control.request();
    await hostState("active", intent);
    const surface = page.documentElement.lastChild;
    expect(surface).not.toBeNull();
    Object.assign(page, { pointerLockElement: surface });
    sent.length = 0;
    await hostState("suspended", intent);
    expect(exitPointerLock).toHaveBeenCalledOnce();
    Object.assign(page, { pointerLockElement: surface });
    page.dispatchEvent(new Event("pointerlockchange"));
    expect(exitPointerLock).toHaveBeenCalledTimes(2);
    expect(sent.some(message => message.type === "release")).toBe(false);
    await hostState("active", intent);
    expect(page.documentElement.lastChild).toBe(surface);
  } finally { await control.dispose(); }
});

it.each(["hidden", "closed"])("keeps control until the last visible input surface is %s", async last => {
  const control = remoteControl();
  const { page, video, grant, sent } = control;
  const view = Object.assign(new EventTarget(), { piikNativeActive: true, closed: false });
  const panel = Object.assign(new EventTarget(), { hidden: false, defaultView: view });
  const create = page.createElement.bind(page);
  vi.spyOn(page, "createElement").mockImplementation(name => Object.assign(create(name), {
    focus() {}, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({}),
  }));
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.assign(video, { parentElement: page.documentElement, style: {} });
  Object.assign(page, { fullscreenElement: page.documentElement });
  const signal = async (target: EventTarget, event: string) => {
    sent.length = 0;
    await act(async () => target.dispatchEvent(new Event(event)));
    return sent;
  };
  try {
    const intent = await control.request();
    await control.hostState("active", intent);
    await control.click("remote.keyboard");
    await act(async () => keyboard.mock.lastCall![0].onSurfaceChange(panel as unknown as Document));
    const reset = { type: "reset", grant };
    expect(await signal(page.defaultView, "blur")).toEqual([reset]);
    expect(await signal(view, "blur")).toEqual([reset]);
    view.piikNativeActive = false;
    expect(await signal(view, "piik-window-activity")).toEqual([reset]);
    panel.hidden = true;
    expect(await signal(panel, "visibilitychange")).toEqual([reset]);
    view.piikNativeActive = true;
    expect(await signal(view, "piik-window-activity")).toEqual([reset]);
    panel.hidden = false;
    expect(await signal(panel, "visibilitychange")).toEqual([]);

    page.hidden = true;
    expect(await signal(page, "visibilitychange")).toEqual([reset]);
    panel.hidden = last === "hidden";
    view.closed = last === "closed";
    const messages = panel.hidden ? await signal(panel, "visibilitychange") : await signal(view, "blur");
    expect(messages).toEqual([reset, { type: "release", intent }]);
  } finally { await control.dispose(); }
});

it("leaves touch controls out while a touchscreen computer is used with its mouse", async () => {
  const control = remoteControl(Object.assign(new EventTarget(), { navigator: { maxTouchPoints: 10 } }));
  const { page, video } = control;
  const create = page.createElement.bind(page);
  vi.spyOn(page, "createElement").mockImplementation(name => Object.assign(create(name), {
    focus() {}, addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({}),
  }));
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("any-pointer") }));
  Object.assign(video, { parentElement: page.documentElement, style: {} });
  try {
    await control.hostState("active", await control.request());
    await control.click("remote.keyboard");
    expect(keyboard.mock.lastCall![0].touch).toBe(false);
  } finally { await control.dispose(); }
});
