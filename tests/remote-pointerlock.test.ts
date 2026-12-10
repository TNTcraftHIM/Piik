import { act, createElement, isValidElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RemoteControl } from "../src/client/components/living/RemoteControl";

const { button, portal } = vi.hoisted(() => ({
  button: vi.fn((_props: { title: string; onClick(): void }) => null),
  portal: vi.fn((_node: ReactElement<{ children: unknown[] }>) => null),
}));
vi.mock("../src/client/components/living/primitives", () => ({ Btn: button, Pill: () => null }));
vi.mock("../src/client/components/living/RemoteKeyboard", () => ({ RemoteKeyboard: () => null }));
vi.mock("react-dom", async importOriginal => ({ ...await importOriginal<typeof import("react-dom")>(), createPortal: portal }));

it("releases game mouse on Host suspension and rejects a late lock without ending its grant", async () => {
  const owner = Object.assign(new EventTarget(), { navigator: {}, HTMLIFrameElement: class {} });
  const element = () => Object.assign(new EventTarget(), {
    appendChild() {}, removeChild() {}, setAttribute() {}, removeAttribute() {},
  });
  const page = Object.assign(new EventTarget(), {
    nodeType: 9, defaultView: owner, hidden: false, hasFocus: () => true,
    createElement: element, createElementNS: element, pointerLockElement: null as unknown,
  });
  Object.assign(owner, { document: page });
  const container = Object.assign(element(), { nodeType: 1, tagName: "DIV", ownerDocument: page });
  const surface = Object.assign(new EventTarget(), { focus() {}, getBoundingClientRect: () => ({}) });
  portal.mockImplementation(node => {
    const input = node.props.children.find((child): child is ReactElement<{ ref: { current: unknown }; className: string }> =>
      isValidElement<{ className?: string }>(child) && Boolean(child.props.className?.includes("lr-remote-input-surface")));
    if (input) input.props.ref.current = surface;
    return null;
  });
  const exitPointerLock = vi.fn(() => { page.pointerLockElement = null; });
  Object.assign(page, { exitPointerLock });
  vi.stubGlobal("window", owner); vi.stubGlobal("document", page); vi.stubGlobal("navigator", owner.navigator);
  vi.stubGlobal("HTMLElement", class {}); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const video = Object.assign(new EventTarget(), { ownerDocument: page, paused: false, ended: false, parentElement: container, style: {} });
  const sent: { type: string; intent?: string }[] = [];
  const channel = Object.assign(new EventTarget(), { readyState: "open", bufferedAmount: 0, send: (data: string) => sent.push(JSON.parse(data)) });
  const state = async (state: "ready" | "active" | "suspended", intent?: string) => act(async () => {
    channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ state, platform: "windows", mode: "ask", ...(intent && { intent, grant: "a".repeat(64) }) }) }));
  });
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(async () => root.render(createElement(RemoteControl, { available: true, channel: channel as unknown as RTCDataChannel, videoRef: { current: video as unknown as HTMLVideoElement } })));
    await state("ready");
    await act(async () => button.mock.calls.findLast(([props]) => props.title === "remote.request")![0].onClick());
    const intent = sent.find(value => value.type === "request")!.intent!;
    await state("active", intent);
    page.pointerLockElement = surface;
    sent.length = 0;
    await state("suspended", intent);
    expect(exitPointerLock).toHaveBeenCalledOnce();
    page.pointerLockElement = surface;
    page.dispatchEvent(new Event("pointerlockchange"));
    expect(exitPointerLock).toHaveBeenCalledTimes(2);
    expect(sent.some(value => value.type === "release")).toBe(false);
    await state("active", intent);
    expect(sent.some(value => value.type === "request")).toBe(false);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});
