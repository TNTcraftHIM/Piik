import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelVoiceSettingsForm } from "../src/client/channel/components/ChannelVoiceSettings";
import type { ChannelController } from "../src/client/channel/types";
import { useVoiceShortcuts } from "../src/client/channel/use-voice-shortcuts";
import { setCopy, t } from "../src/client/ui/copy";
import { navigateMenu } from "../src/client/ui/menu-navigation";
import {
  releasesVoiceShortcut, voiceShortcutDefaults, voiceShortcutFromEvent, voiceShortcutsWithDefaults, type VoiceShortcutBinding,
} from "../src/client/channel/voice-shortcut-binding";

afterEach(() => vi.unstubAllGlobals());

const chord = (key: string): VoiceShortcutBinding => ({ key, ctrl: true, alt: false, shift: true, meta: false });

describe("voice shortcut bindings", () => {
  it("keeps the remote stop family out of voice shortcut capture", () => {
    const record = (value: string, modifiers: Partial<KeyboardEvent> = {}) =>
      voiceShortcutFromEvent(Object.assign(key("keydown", value), modifiers) as KeyboardEvent);

    expect(record("F1", { altKey: true, shiftKey: false })).toBeNull();
    expect(record("F9", { altKey: true })).toBeNull();
    expect(record("F10", { altKey: true, shiftKey: false, metaKey: true })).toBeNull();
    expect(record("F11", { altKey: true, metaKey: true })).toBeNull();
    expect(record("F9")).toEqual(chord("F9"));
    expect(record("f", { altKey: true })).toEqual({ ...chord("F"), alt: true });
    expect(record("v", { ctrlKey: false, shiftKey: false })).toEqual({ ...chord("V"), ctrl: false, shift: false });
  });

  it("adds the talk default to stored bindings unless another action already holds its chord", () => {
    expect(voiceShortcutsWithDefaults(false, {})).toEqual(voiceShortcutDefaults(false));
    expect(voiceShortcutsWithDefaults(false, { microphone: chord("Q"), listening: null })).toEqual({
      microphone: chord("Q"), listening: null, talk: chord("V") });
    expect(voiceShortcutsWithDefaults(false, { microphone: chord("M"), listening: chord("V") }).talk).toBeNull();
    expect(voiceShortcutsWithDefaults(true, { talk: null }).talk).toBeNull();
  });

  it.each(["KeyV", ""])("ends a held chord when its key or one of its modifiers comes up (code %o)", code => {
    const press = { binding: chord("V"), code };
    expect(releasesVoiceShortcut(press, { key: "v", code })).toBe(true);
    expect(releasesVoiceShortcut(press, { key: "Shift", code: "ShiftLeft" })).toBe(true);
    expect(releasesVoiceShortcut(press, { key: "Control", code: "ControlLeft" })).toBe(true);
    expect(releasesVoiceShortcut(press, { key: "Alt", code: "AltLeft" })).toBe(false);
    expect(releasesVoiceShortcut(press, { key: "M", code: code && "KeyM" })).toBe(false);
  });
});

function page() {
  const view = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
  const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: view, hidden: false, hasFocus: () => true, activeElement: null });
  Object.assign(view, { document: doc });
  vi.stubGlobal("window", view); vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { platform: "Win32" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { view, doc };
}

const editor = { nodeType: 1, isContentEditable: false, closest: (selector: string) => selector.includes("textarea") };

function key(type: "keydown" | "keyup", value: string, { repeat = false, path = [] as unknown[] } = {}) {
  return Object.assign(new Event(type, { cancelable: true }), {
    key: value, code: "", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat,
    isComposing: false, keyCode: 0, getModifierState: () => false, composedPath: () => path,
  });
}

async function dock(props: { room?: string; talk?: (pressed: boolean) => void; shortcutDocument?: Document }, pointer?: EventTarget) {
  const { view, doc } = page();
  if (pointer) Object.assign(view, {
    matchMedia: () => pointer,
    localStorage: { getItem: () => JSON.stringify({ voiceShortcuts: { talk: chord("Q") } }) },
  });
  const toggle = vi.fn(() => true);
  let shortcuts!: ReturnType<typeof useVoiceShortcuts>;
  function Dock({ room = "room", talk, shortcutDocument }: typeof props) {
    shortcuts = useVoiceShortcuts(room, toggle, undefined, talk, shortcutDocument);
    return null;
  }
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument: doc }) as unknown as HTMLElement);
  await act(async () => root.render(createElement(Dock, props)));
  const press = async (event: Event) => { await act(async () => { doc.dispatchEvent(event); }); return event; };
  return { view, doc, toggle, press, current: () => shortcuts,
    render: (next: typeof props) => act(async () => root.render(createElement(Dock, next))),
    unmount: () => act(async () => root.unmount()) };
}

it("saves only the edited shortcut and keeps what another window chose", async () => {
  const fixture = await dock({});
  try {
    let stored = JSON.stringify({ voiceShortcuts: { listening: chord("L") } });
    Object.assign(fixture.view, { localStorage: { getItem: () => stored, setItem: (_: string, value: string) => { stored = value; } } });
    await act(async () => fixture.current().save({ microphone: chord("Q") }));
    expect(JSON.parse(stored).voiceShortcuts).toEqual({ microphone: chord("Q"), listening: chord("L") });
  } finally { await fixture.unmount(); }
});

describe("push-to-talk shortcut", () => {
  it("keeps saved chords usable when a touch surface hides the keyboard controls", async () => {
    const pointer = Object.assign(new EventTarget(), { matches: true });
    const talk = vi.fn();
    const fixture = await dock({ talk }, pointer);
    try {
      expect(fixture.current().hideShortcuts).toBe(true);
      await fixture.press(Object.assign(key("keydown", "Q"), { isComposing: true, code: "KeyQ" }));
      expect(talk).not.toHaveBeenCalled();
      await fixture.press(key("keydown", "Q"));
      await fixture.press(key("keyup", "Q"));
      expect(talk.mock.calls).toEqual([[true], [false]]);
      await act(() => { pointer.matches = false; pointer.dispatchEvent(new Event("change")); });
      expect(fixture.current().hideShortcuts).toBe(false);
      expect(fixture.current().bindings.talk).toEqual(chord("Q"));
    } finally { await fixture.unmount(); }
  });
  it("uses the speaking overlay's document while controls remain on the page and releases it on return", async () => {
    const overlayView = new EventTarget();
    const overlay = Object.assign(new EventTarget(), { nodeType: 9, defaultView: overlayView, hidden: false, hasFocus: () => true, activeElement: null });
    const talk = vi.fn();
    const fixture = await dock({ talk, shortcutDocument: overlay as unknown as Document });
    const pressOverlay = (event: Event) => act(async () => { overlay.dispatchEvent(event); });
    try {
      await pressOverlay(key("keydown", "M"));
      expect(fixture.toggle.mock.calls).toEqual([["microphone"]]);
      await fixture.press(key("keydown", "D"));
      expect(fixture.toggle.mock.calls).toEqual([["microphone"], ["listening"]]);
      await pressOverlay(key("keydown", "V"));
      expect(talk.mock.calls).toEqual([[true]]);
      await act(async () => { overlayView.dispatchEvent(new Event("blur")); });
      expect(talk.mock.calls).toEqual([[true], [false]]);
      await pressOverlay(key("keydown", "V"));
      await fixture.render({ talk });
      expect(talk.mock.calls).toEqual([[true], [false], [true], [false]]);
      await pressOverlay(key("keydown", "M"));
      expect(fixture.toggle).toHaveBeenCalledTimes(2);
      await fixture.press(key("keydown", "M"));
      expect(fixture.toggle).toHaveBeenCalledTimes(3);
    } finally { await fixture.unmount(); }
  });

  it("holds from key down to key up and ignores repeats", async () => {
    const talk = vi.fn();
    const { press, toggle, current, unmount } = await dock({ talk });
    try {
      expect((await press(key("keydown", "V"))).defaultPrevented).toBe(true);
      expect(talk.mock.calls).toEqual([[true]]);
      expect(current().talking).toBe(true);
      await press(key("keydown", "V", { repeat: true }));
      await press(key("keyup", "M"));
      expect(talk.mock.calls).toEqual([[true]]);
      await press(key("keyup", "v"));
      expect(talk.mock.calls).toEqual([[true], [false]]);
      expect(current().talking).toBe(false);
      await press(key("keyup", "v"));
      expect(talk).toHaveBeenCalledTimes(2);

      // Letting go of a modifier first also releases.
      await press(key("keydown", "V"));
      await press(key("keyup", "Shift"));
      expect(talk.mock.calls.slice(2)).toEqual([[true], [false]]);
      // The toggles keep their own path.
      await press(key("keydown", "M"));
      expect(toggle).toHaveBeenCalledWith("microphone");
      expect(talk).toHaveBeenCalledTimes(4);
    } finally { await unmount(); }
  });

  it("holds a single key until that key comes up, whatever character it reports by then", async () => {
    const talk = vi.fn();
    const { press, toggle, current, unmount } = await dock({ talk });
    const bare = (event: Event, code: string, modifiers = {}) => Object.assign(event, { ctrlKey: false, shiftKey: false, code, ...modifiers });
    const one = { ...chord("1"), ctrl: false, shift: false };
    try {
      await act(async () => current().save({ talk: one, microphone: { ...one, key: "M" } }));
      await press(bare(key("keydown", "1"), "Digit1"));
      await press(bare(key("keydown", "Shift"), "ShiftLeft", { shiftKey: true }));
      expect(talk.mock.calls).toEqual([[true]]);
      await press(bare(key("keyup", "!"), "Digit1", { shiftKey: true }));
      expect(talk.mock.calls).toEqual([[true], [false]]);

      // macOS never reports a key released while Command is down.
      await press(bare(key("keydown", "1"), "Digit1"));
      await press(bare(key("keydown", "Meta"), "MetaLeft", { metaKey: true }));
      expect(talk.mock.calls.slice(2)).toEqual([[true], [false]]);

      expect((await press(bare(key("keydown", "m"), "KeyM"))).defaultPrevented).toBe(true);
      expect((await press(bare(key("keydown", "m", { repeat: true }), "KeyM"))).defaultPrevented).toBe(true);
      expect((await press(bare(key("keydown", "m", { path: [editor] }), "KeyM"))).defaultPrevented).toBe(false);
      expect(toggle.mock.calls).toEqual([["microphone"]]);
    } finally { await unmount(); }
  });

  it("releases on Command up even without its keydown, and accepts a fresh press immediately", async () => {
    const talk = vi.fn();
    const fixture = await dock({ talk });
    const down = () => Object.assign(key("keydown", "v"), { code: "KeyV", ctrlKey: false, shiftKey: false });
    try {
      await act(async () => fixture.current().save({ talk: { ...chord("V"), ctrl: false, shift: false } }));
      await fixture.press(down());
      await fixture.press(Object.assign(key("keyup", "Meta"), { code: "MetaLeft" }));
      await fixture.press(down());
      await fixture.press(Object.assign(key("keyup", "v"), { code: "KeyV" }));
      expect(talk.mock.calls).toEqual([[true], [false], [true], [false]]);
    } finally { await fixture.unmount(); }
  });

  it("keeps page-only keys out of an inactive surface and text composition", async () => {
    const talk = vi.fn();
    const fixture = await dock({ talk });
    const bare = { ...chord("V"), ctrl: false, shift: false };
    const press = (letter: string, extra = {}) => fixture.press(Object.assign(key("keydown", letter), {
      ctrlKey: false, shiftKey: false, code: "Key" + letter, ...extra,
    }));
    try {
      await act(async () => fixture.current().save({ talk: bare, microphone: { ...bare, key: "M" } }));
      for (const extra of [{ isComposing: true }, { keyCode: 229 }, { getModifierState: () => true }]) {
        expect((await press("M", extra)).defaultPrevented).toBe(false);
      }
      await press("V");
      Object.assign(fixture.view, { piikNativeActive: false });
      await act(async () => { fixture.view.dispatchEvent(new Event("piik-window-activity")); });
      expect(talk.mock.calls).toEqual([[true], [false]]);
      expect((await press("M")).defaultPrevented).toBe(false);
      expect((await press("V")).defaultPrevented).toBe(false);
      expect(fixture.toggle).not.toHaveBeenCalled();
      expect(talk).toHaveBeenCalledTimes(2);
    } finally { await fixture.unmount(); }
  });

  it("releases the original press even when React has not rendered or the binding was cleared", async () => {
    const talk = vi.fn();
    const fixture = await dock({ talk });
    try {
      await act(async () => {
        fixture.doc.dispatchEvent(key("keydown", "V"));
        fixture.doc.dispatchEvent(key("keyup", "V"));
      });
      expect(talk.mock.calls).toEqual([[true], [false]]);
      await fixture.press(key("keydown", "V"));
      await act(async () => fixture.current().save({ talk: null }));
      await fixture.press(key("keyup", "V"));
      expect(talk.mock.calls.slice(2)).toEqual([[true], [false]]);
    } finally { await fixture.unmount(); }
  });

  it.each([
    ["the window loses focus", ({ view }: { view: EventTarget }) => view.dispatchEvent(new Event("blur"))],
    ["the page becomes hidden", ({ doc }: { doc: EventTarget & { hidden: boolean } }) => { doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange")); }],
    ["the page is frozen", ({ doc }: { doc: EventTarget }) => doc.dispatchEvent(new Event("freeze"))],
  ])("releases when %s, so a lost key-up cannot leave the microphone open", async (_case, lose) => {
    const talk = vi.fn();
    const fixture = await dock({ talk });
    try {
      await fixture.press(key("keydown", "V"));
      await act(async () => { lose(fixture); });
      expect(talk.mock.calls).toEqual([[true], [false]]);
      expect(fixture.current().talking).toBe(false);
    } finally { await fixture.unmount(); }
  });

  it("ignores the chord while an editor has the keyboard, but still releases there", async () => {
    const talk = vi.fn();
    const { press, unmount } = await dock({ talk });
    try {
      expect((await press(key("keydown", "V", { path: [editor] }))).defaultPrevented).toBe(false);
      expect(talk).not.toHaveBeenCalled();
      await press(key("keydown", "V"));
      await press(key("keyup", "V", { path: [editor] }));
      expect(talk.mock.calls).toEqual([[true], [false]]);
    } finally { await unmount(); }
  });

  it("keeps a held input across room targets and releases when its mode or callback changes", async () => {
    const talk = vi.fn();
    const fixture = await dock({});
    try {
      expect((await fixture.press(key("keydown", "V"))).defaultPrevented).toBe(false);
      expect(fixture.current().talking).toBe(false);

      await fixture.render({ talk });
      await fixture.press(key("keydown", "V"));
      expect(fixture.current().talking).toBe(true);
      await fixture.render({});
      expect(fixture.current().talking).toBe(false);

      await fixture.render({ talk });
      await fixture.press(key("keydown", "V"));
      await fixture.render({ talk, room: "other" });
      expect(talk.mock.calls).toEqual([[true], [false], [true]]);
      expect(fixture.current().talking).toBe(true);
      const nextTalk = vi.fn();
      await fixture.render({ talk: nextTalk, room: "other" });
      expect(talk.mock.calls).toEqual([[true], [false], [true], [false]]);
      expect(fixture.current().talking).toBe(false);
      expect(nextTalk).not.toHaveBeenCalled();
    } finally { await fixture.unmount(); }
  });
});

it.each(["r", "m"])("keeps the letter %s typed in an open menu away from a single-key shortcut", letter => {
  const item = { textContent: "Room settings", querySelector: () => null, focus: vi.fn() };
  const preventDefault = vi.fn();
  navigateMenu({ key: letter, nativeEvent: {}, preventDefault,
    currentTarget: { ownerDocument: { activeElement: item }, querySelectorAll: () => [item] } } as unknown as ReactKeyboardEvent<HTMLDivElement>);
  expect(preventDefault).toHaveBeenCalled();
  expect(item.focus).toHaveBeenCalledTimes(letter === "r" ? 1 : 0);
});

describe("microphone mode settings", () => {
  const settings = (mode: "open" | "push" | "activity", talk: VoiceShortcutBinding | null, captured = false, hideShortcuts = false, idle = false, busy = false) => {
    const channel = {
      voiceBusy: () => busy, pending: new Set(busy ? ["voice-input"] : []), sessionId: "me", listeningVolume: 1, microphones: async () => [], microphoneLevel: () => undefined,
      state: { publications: captured ? [{ kind: "voice", sessionId: "me" }] : [] },
      voiceTransmission: { mode, activationThreshold: -45 }, voiceInput: { deviceId: "", volume: 1, processing: "standard" },
    } as unknown as ChannelController;
    const shortcuts = {
      bindings: { microphone: chord("M"), listening: chord("D"), talk }, mac: false, save: vi.fn(), reset: vi.fn(),
      recording: null, setRecording: vi.fn(), talking: false, hideShortcuts,
      background: { available: idle, enabled: idle, idle, enable: vi.fn(), report: undefined, error: undefined, pending: false, recordReady: true },
    } as ReturnType<typeof useVoiceShortcuts>;
    setCopy({ lang: "en" });
    return renderToStaticMarkup(createElement(ChannelVoiceSettingsForm, { channel, shortcuts }));
  };
  it("keeps the microphone picker focusable while changing inputs", () => {
    vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices: vi.fn(), getUserMedia: vi.fn() } });
    const picker = settings("open", null, false, false, false, true).match(/<select[^>]*>/)?.[0];
    expect(picker).toContain('aria-busy="true"');
    expect(picker).not.toContain("disabled");
  });

  const talkRow = t("en", "voice.shortcuts.edit", { action: t("en", "voice.mode.push"), shortcut: "Ctrl + Shift + V" });

  it("keeps the background control available without claiming Windows keys before joining voice", () => {
    const html = settings("open", null, false, false, true);
    expect(html).toContain(t("en", "voice.shortcuts.background"));
    expect(html).toContain(t("en", "voice.shortcuts.backgroundIdle"));
    expect(html).not.toContain(t("en", "voice.shortcuts.backgroundPending"));
    expect(settings("open", null)).not.toContain(t("en", "voice.shortcuts.background"));
  });

  it("offers the three modes, open microphone selected by default", () => {
    const html = settings("open", chord("V"));
    for (const mode of ["open", "push", "activity"] as const) expect(html).toContain(`<span>${t("en", `voice.mode.${mode}`)}</span>`);
    expect(html).toMatch(/<label class="is-selected"><input type="radio" [^>]*checked="" value="open"\/>/);
    expect(html).toContain(t("en", "voice.mode.openHint"));
    expect(html).not.toContain(talkRow);
    expect(html).not.toContain(t("en", "voice.mode.sensitivity"));
  });

  it("omits keyboard controls on touch but keeps a previously selected push mode visible until changed", () => {
    const html = settings("open", chord("V"), false, true);
    expect(html).not.toContain(t("en", "voice.shortcuts.title"));
    expect(html).not.toContain('value="push"');
    for (const binding of [null, chord("Q")]) {
      const saved = settings("push", binding, false, true);
      expect(saved).toContain('checked="" value="push"');
      expect(saved).toContain('value="open"');
      expect(saved).toContain('value="activity"');
      expect(saved).not.toContain(t("en", "voice.shortcuts.title"));
      expect(saved).toContain(binding ? t("en", "voice.mode.pushHint", { shortcut: "Ctrl + Shift + Q" }) : t("en", "voice.shortcuts.unbound"));
      expect(saved).not.toContain(t("en", "voice.mode.pushUnbound"));
    }
  });

  it("shows the talk shortcut and where it works only in push to talk", () => {
    const html = settings("push", chord("V"));
    expect(html).toContain(talkRow);
    expect(html).toContain(t("en", "voice.mode.pushHint", { shortcut: "Ctrl + Shift + V" }));
    expect(settings("push", null)).toContain(t("en", "voice.mode.pushUnbound"));
  });

  it("shows sensitivity in voice activation, with a meter only while the microphone is captured", () => {
    const html = settings("activity", chord("V"));
    expect(html).toContain(t("en", "voice.mode.sensitivity"));
    expect(html).toMatch(/type="range" min="-70" max="-10" step="1"[^>]*value="-45"/);
    expect(html).toContain(t("en", "voice.mode.levelUnavailable"));
    const captured = settings("activity", chord("V"), true);
    expect(captured).toContain("c3-voice-activation-meter");
    expect(captured).not.toContain(t("en", "voice.mode.levelUnavailable"));
  });
});

it("does not assign a second action to a shortcut taken in another tab", async () => {
  const fixture = await dock({});
  try {
    let stored = JSON.stringify({ voiceShortcuts: { talk: chord("Q") } });
    Object.assign(fixture.view, { localStorage: { getItem: () => stored, setItem: (_: string, value: string) => { stored = value; } } });
    const before = fixture.current().bindings.microphone;
    await act(async () => { expect(fixture.current().save({ microphone: chord("Q") })).toBe("talk"); });
    expect(JSON.parse(stored).voiceShortcuts).toEqual({ talk: chord("Q") });
    expect(fixture.current().bindings.microphone).toEqual(before);
    await act(async () => { fixture.current().reset(); });
    expect(JSON.parse(stored).voiceShortcuts).toEqual(voiceShortcutDefaults(false));
  } finally { await fixture.unmount(); }
});
