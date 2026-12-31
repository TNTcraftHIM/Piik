import { act, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { mountReactDOM } from "./fixtures/react-dom";
import { RangeSlider } from "../src/client/components/living/primitives";
import { ChannelWatchVideo } from "../src/client/channel/components/ChannelWatchVideo";
import type { WatchPlayer } from "../src/client/channel/watch-playback";
import { setCopy } from "../src/client/ui/copy";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
test.each(["talk", "disabled", "composition", "other", "ordinary", "switched", "blur", "claimed", "fullscreen", "chat", "remote", "tap", "repeat", "focusout", "ctrl", "altGraph"])("watch keys stay with their owner %s", async mode => {
  const { root, container } = mountReactDOM();
  setCopy({ lang: "en" });
  const player = { presentation: { kind: "external" }, media: {}, hasPresentedFrame: true, subscribeMedia: () => () => {},
    mediaState: { duration: 120, position: 30, paused: true } } as unknown as WatchPlayer;
  const playback = vi.fn();
  const render = (disabled = false, activityId = "A") => act(async () => root.render(createElement(ChannelWatchVideo, {
    player, activityId, owned: true, paused: true, label: "Fixture", presentation: "full", theaterMode: false,
    onToggleTheater: vi.fn(), onPlayback: playback, onResume: vi.fn(), disabled,
    website: true, originalPageAvailable: false, onFocusWindow: vi.fn(),
  })));
  try {
    await render();
    const target = container.getElementsByTagName("input")[0];
    expect(target).toBeDefined();
    if (mode === "fullscreen") Object.defineProperty(document, "fullscreenElement", { value: container });
    const dispatch = (type: string, name: string, to: unknown = target, repeat = false) => {
      const event = Object.assign(new Event(type, { cancelable: true }), { key: name, code: name,
        repeat, ctrlKey: mode === "ctrl", isComposing: mode === "composition", getModifierState: () => mode === "altGraph" });
      if (mode === "claimed") event.preventDefault();
      Object.defineProperty(event, "target", { value: to });
      window.dispatchEvent(event);
    };
    const key = (type: string, name: string, to?: unknown) => act(async () => { dispatch(type, name, to); });
    if (mode === "tap" || mode === "repeat") {
      await act(async () => {
        dispatch("keydown", "ArrowRight");
        if (mode === "repeat") {
          dispatch("keydown", "ArrowRight", target, true);
          dispatch("keyup", "v");
          expect(playback).not.toHaveBeenCalled();
          dispatch("keydown", "ArrowRight", target, true);
        }
        dispatch("keyup", "ArrowRight");
      });
      expect(playback).toHaveBeenCalledExactlyOnceWith({ position: mode === "tap" ? 35 : 45 });
      return;
    }
    const remote = document.createElement("div");
    remote.className = "lr-remote-input-surface";
    await key("keydown", "ArrowRight", mode === "chat" ? document.createElement("textarea")
      : mode === "remote" ? remote : mode === "other" ? document.createElement("video") : target);
    if (mode === "switched") await render(false, "B");
    if (mode === "focusout") {
      await key("focusout", "");
      expect(playback).toHaveBeenCalledExactlyOnceWith({ position: 35 });
    }
    if (mode === "blur") await key("blur", "");
    if (mode === "talk") {
      await key("keyup", "v");
      expect(playback).not.toHaveBeenCalled();
    }
    if (mode === "disabled") await render(true);
    await key("keyup", "ArrowRight");
    if (["ordinary", "talk", "blur", "fullscreen", "focusout"].includes(mode)) expect(playback).toHaveBeenCalledExactlyOnceWith({ position: 35 });
    else expect(playback).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

test.each([
  ["live window", "35"], ["keyboard", "65"], ["narrow bar", "60"], ["leave", "63"],
])("the timeline bubble follows the active input (%s)", async (mode, expected) => {
  const { root, container, dispatch } = mountReactDOM();
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "20px" }));
  const render = (min: number, value: number) => act(() => root.render(createElement(RangeSlider, {
    min, max: min + 100, value, onInput: vi.fn(), bubble: (at: number) => String(at),
  })));
  try {
    await render(0, 60);
    const input = container.getElementsByTagName("input")[0];
    let width = 120;
    Object.assign(input, { getBoundingClientRect: () => ({ left: 40, width }) });
    // A 20 px thumb leaves 100 px of travel, starting at x=50.
    const move = () => act(() => dispatch("pointermove", input, undefined,
      { pointerType: "mouse", pointerId: 1, clientX: 75, clientY: 0 }));
    await move();
    expect(container.textContent).toBe("25");
    if (mode === "live window") await render(10, 70);
    if (mode === "keyboard") {
      // React uses the legacy input event shim in the synthetic document.
      Object.assign(input, { attachEvent() {}, detachEvent() {} });
      await act(() => { dispatch("focusin", input); dispatch("keydown", input, "ArrowRight"); });
      await render(0, 65);
    }
    if (mode === "narrow bar") { width = 12; await move(); }
    if (mode === "leave") {
      await render(0, 63);
      await act(() => dispatch("pointerout", input));
    }
    expect(container.textContent).toBe(expected);
    if (mode === "keyboard") await act(() => dispatch("focusout", input));
  } finally { await act(() => root.unmount()); }
});
