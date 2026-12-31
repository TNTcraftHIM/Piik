import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { RemoteKeyboard } from "../src/client/components/living/RemoteKeyboard";
import { say, setCopy } from "../src/client/ui/copy";
import { RemoteInputSession } from "../src/client/remote-control/input-session";
import { RemoteKeyboardPresses } from "../src/client/remote-control/keyboard";
import { RemoteTouchpad } from "../src/client/remote-control/touchpad";
import { mountReactDOM } from "./fixtures/react-dom";

function mountKeyboard() {
  const mounted = mountReactDOM();
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation(tag => {
    const node = create(tag);
    return Object.assign(node, {
      append(child: Node) { node.appendChild(child); },
      remove() { node.parentNode?.removeChild(node); },
    });
  });
  return mounted;
}

it.each(["windows", "darwin", "linux"] as const)("names the remote keyboard's visible keys and shortcuts on %s", async platform => {
  const { root, container, dispatch } = mountKeyboard();
  const input = vi.fn();
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  const button = (caption: string) => buttons().find(item => item.textContent === caption)!;
  try {
    await setCopy({ lang: "zh" });
    await act(() => root.render(createElement(RemoteKeyboard, {
      platform, input, touch: true, close() {}, releaseKey: 10, onReleaseKeyChange() {},
    })));
    for (const label of ["ABC", "123", "Fn", "Esc", "Tab"]) {
      expect(button(label).getAttribute("aria-label")).toContain(label);
    }
    expect(button("↑").getAttribute("aria-label")).toBe(say("remote.key.ArrowUp"));
    if (platform === "darwin") expect(button("Cmd").getAttribute("aria-label")).toContain("Cmd");
    await act(() => dispatch("click", button("Fn")));
    expect(button("PgUp").getAttribute("aria-label")).toContain("PgUp");
    expect(button("PgUp").getAttribute("aria-label")).toContain(say("remote.key.PageUp"));
    expect(button("Home").getAttribute("aria-label")).toBe(say("remote.key.Home"));
    await act(() => dispatch("click", button(say("remote.keys.text"))));
    const chord = platform === "darwin" ? "Cmd+C" : "Ctrl+C";
    for (const item of buttons().filter(item => item.textContent?.includes("+") || item.textContent === "Win")) {
      expect(item.getAttribute("aria-label")).toContain(item.textContent);
    }
    expect(button(chord).getAttribute("aria-label")).toContain(say("remote.key.ControlC"));
    await act(() => dispatch("click", button(chord)));
    const modifier = platform === "darwin" ? "MetaLeft" : "ControlLeft";
    expect(input.mock.calls.map(([event]) => [event.code, event.down])).toEqual([
      [modifier, true], ["KeyC", true], ["KeyC", false], [modifier, false],
    ]);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("offers the key that ends control only where there are keys", async () => {
  const { root, container } = mountKeyboard();
  let touchOnly = false;
  Object.assign(window, { matchMedia: () => ({ matches: touchOnly, addEventListener() {}, removeEventListener() {} }) });
  const show = async (key: string) => {
    await act(() => root.render(createElement(RemoteKeyboard, {
      key, platform: "windows", input() {}, touch: true, close() {}, releaseKey: 10, onReleaseKeyChange() {},
      virtualSticks: { checked: true, onChange() {} },
    })));
    expect(container.textContent).toContain(say("remote.virtualSticks"));
    return container.textContent?.includes(say("remote.releaseKey"));
  };
  try {
    await setCopy({ lang: "zh" });
    expect(await show("computer")).toBe(true);
    touchOnly = true;
    expect(await show("phone")).toBe(false);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

class Channel extends EventTarget {
  readyState = "open" as RTCDataChannelState;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(value: string) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = "closed"; this.dispatchEvent(new Event("close")); }
  receive(value: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
}

const grant = "a".repeat(64);
const ready = { mode: "room", platform: "windows", state: "ready", capabilities: ["text"] };
function setup() {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  const renew = () => {
    channel.receive(ready);
    session.request();
    const intent = channel.sent.at(-1)?.intent;
    channel.receive({ ...ready, state: "active", grant, intent });
    channel.sent.length = 0;
  };
  renew();
  const input: RemoteInputSession["input"] = event => session.input(event);
  const stick = new RemoteTouchpad(() => null, input, () => {}, () => {}, { scale: 1, transform: () => {} });
  return { channel, session, keyboard: new RemoteKeyboardPresses(input), stick, renew };
}
const key = (code: string, down: boolean) => ({ type: "key", code, down, grant });

it("keeps a selected modifier across keys without repeating it and releases it on reset", () => {
  vi.useFakeTimers();
  try {
    const { keyboard, session, channel } = setup();
    const events = channel.sent;
    keyboard.down(-2, ["ControlLeft"], false);
    keyboard.tap(["ControlLeft", "KeyC"]);
    keyboard.tap(["ControlLeft", "KeyV"]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([
      key("ControlLeft", true),
      key("KeyC", true), key("KeyC", false),
      key("KeyV", true), key("KeyV", false),
    ]);
    keyboard.reset();
    expect(events.at(-1)).toEqual(key("ControlLeft", false));
    expect(vi.getTimerCount()).toBe(0);
    session.dispose();
  } finally { vi.useRealTimers(); }
});

it("holds and repeats virtual chords, shares modifiers, and releases every contact on retirement", () => {
  vi.useFakeTimers();
  try {
    const { keyboard, session, channel } = setup();
    const events = channel.sent;
    keyboard.down(1, ["ControlLeft", "KeyA"]);
    keyboard.down(2, ["ControlLeft", "KeyC"]);
    keyboard.up(1);
    expect(events).toEqual([
      key("ControlLeft", true), key("KeyA", true),
      key("KeyC", true), key("KeyA", false),
    ]);
    vi.advanceTimersByTime(450);
    expect(events.slice(-2)).toEqual(Array(2).fill(key("KeyC", true)));
    keyboard.reset(); keyboard.up(2);
    expect(events.slice(-2)).toEqual([
      key("KeyC", false), key("ControlLeft", false),
    ]);
    const count = events.length;
    vi.advanceTimersByTime(1000);
    expect(events).toHaveLength(count);
    keyboard.tap(["MetaLeft", "Space"]);
    expect(events.slice(-4)).toEqual([
      key("MetaLeft", true), key("Space", true),
      key("Space", false), key("MetaLeft", false),
    ]);
    expect(vi.getTimerCount()).toBe(0);
    session.dispose();
  } finally { vi.useRealTimers(); }
});

it("keeps a joystick key held through an on-screen tap", () => {
  const { channel, keyboard, stick, session } = setup();
  stick.direction(0, -1);
  keyboard.tap(["KeyW"]);
  expect(channel.sent).toEqual([key("KeyW", true)]);
  stick.direction(0, 0);
  expect(channel.sent).toEqual([key("KeyW", true), key("KeyW", false)]);
  session.dispose();
});

it("keeps an on-screen key held and repeating after the stick is disabled", () => {
  vi.useFakeTimers();
  const { channel, keyboard, stick, session } = setup();
  try {
    keyboard.down(1, ["KeyW"]);
    stick.direction(0, -1);
    stick.direction(0, 0); // The same neutral callback used when hiding the stick.
    expect(channel.sent).toEqual([key("KeyW", true)]);
    vi.advanceTimersByTime(450);
    expect(channel.sent).toEqual([key("KeyW", true), key("KeyW", true), key("KeyW", true)]);
    keyboard.up(1);
    expect(channel.sent.at(-1)).toEqual(key("KeyW", false));
  } finally {
    keyboard.reset(); session.dispose(); vi.useRealTimers();
  }
});

it("counts physical keyboard repeat separately from virtual press and release", () => {
  const { channel, keyboard, session } = setup();
  session.input({ type: "key", code: "KeyW", down: true });
  keyboard.down(1, ["KeyW"], false);
  session.input({ type: "key", code: "KeyW", down: true, repeat: true });
  session.input({ type: "key", code: "KeyW", down: false });
  expect(channel.sent).toEqual([key("KeyW", true), key("KeyW", true)]);
  keyboard.reset();
  expect(channel.sent.at(-1)).toEqual(key("KeyW", false));
  session.dispose();
});

it.each(["reset", "revoke", "release"] as const)("clears old holds on %s and waits for fresh presses", transition => {
  vi.useFakeTimers();
  const { channel, keyboard, stick, session, renew } = setup();
  try {
    stick.direction(0, -1);
    keyboard.down(1, ["KeyW"]);
    const before = [key("KeyW", true)];
    if (transition === "reset") {
      session.input({ type: "reset" });
      expect(channel.sent).toEqual([...before, { type: "reset", grant }]);
    } else if (transition === "revoke") {
      channel.receive({ ...ready, intent: session.state?.intent });
      expect(channel.sent).toEqual(before);
      renew();
    } else {
      const intent = session.state?.intent;
      session.release();
      expect(channel.sent).toEqual([...before, { type: "release", intent }]);
      renew();
    }
    channel.sent.length = 0;
    vi.advanceTimersByTime(450);
    session.input({ type: "key", code: "KeyW", down: true, repeat: true });
    stick.reset();
    expect(channel.sent).toEqual([]);
    keyboard.down(2, ["KeyW"], false);
    keyboard.up(1);
    expect(channel.sent).toEqual([key("KeyW", true)]);
    keyboard.up(2);
    expect(channel.sent).toEqual([key("KeyW", true), key("KeyW", false)]);
  } finally {
    keyboard.reset(); session.dispose(); vi.useRealTimers();
  }
});
