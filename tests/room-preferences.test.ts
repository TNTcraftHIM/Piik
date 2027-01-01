import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ROOM_LAYOUT, readRoomPreferences, saveRoomPreferences } from "../src/client/lib/room-preferences";
import { chatOverlay, setChatOverlay } from "../src/client/lib/chat-overlay";
import { validateCustomFeedbackClip } from "../src/client/channel/feedback-clip";
import { voiceShortcutsWithDefaults } from "../src/client/channel/voice-shortcut-binding";

afterEach(() => vi.unstubAllGlobals());

function storage() {
  const values = new Map<string, string>();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } }));
  return values;
}

it("keeps independent room-tool choices across reads without storing private runtime fields", () => {
  const values = storage();
  expect(readRoomPreferences().previewAutoPause).toBe(true);
  expect(readRoomPreferences().roomLayout).toBeUndefined();
  expect(readRoomPreferences().remoteTouchMode).toBe("direct");
  saveRoomPreferences({ roomLayout: "minimal", pictureFit: "cover", previewAutoPause: false, keyboardPage: "text", combineKeys: true });
  saveRoomPreferences({ remoteReleaseKey: 9, remoteStopKey: 8, remoteTouchMode: "trackpad",
    voiceListeningVolume: 1.5, voiceInput: { deviceId: "", volume: 2, processing: "enhanced" } });
  expect(readRoomPreferences()).toMatchObject({ roomLayout: "minimal", pictureFit: "cover", previewAutoPause: false, keyboardPage: "text",
    combineKeys: true, remoteReleaseKey: 9, remoteStopKey: 8, remoteTouchMode: "trackpad",
    voiceListeningVolume: 1.5, voiceInput: { deviceId: "", volume: 2, processing: "enhanced" } });

  // Storage accepts only the preference contract, even if a caller supplies a
  // room snapshot with credentials, text or actual held input by mistake.
  saveRoomPreferences(Object.assign({ overlayEnabled: true }, {
    password: "private", grant: "private", text: "private", modifiers: ["ControlLeft"], controller: "other-peer",
  }));
  const saved = JSON.parse([...values.values()][0]);
  expect(saved.overlayEnabled).toBe(true);
  expect(saved.remoteTouchMode).toBe("trackpad");
  for (const field of ["password", "grant", "text", "modifiers", "controller"]) expect(saved).not.toHaveProperty(field);
  expect([...values.values()][0]).not.toContain("private");
  expect(readRoomPreferences().pictureFit).toBe("cover");
  saveRoomPreferences(JSON.parse('{"remoteTouchMode":"unknown"}'));
  expect(readRoomPreferences().remoteTouchMode).toBe("trackpad");
  values.set("piik:room-preferences:v1", JSON.stringify({ pictureFit: "cover", pictureRotation: 90 }));
  expect(readRoomPreferences()).toMatchObject({ pictureFit: "cover", remoteTouchMode: "direct" });
  expect(readRoomPreferences()).not.toHaveProperty("pictureRotation");
  values.set("piik:room-preferences:v1", JSON.stringify({ overlayAppearance: { scale: 1.2, opacity: .7 } }));
  expect(readRoomPreferences().overlayAppearance).toEqual({ scale: 1.2, opacity: .7, speed: 1, colorBySender: false });
});

it("isolates nested preferences across reads and observes external edits after a failed write", () => {
  const values = storage();
  const key = "piik:room-preferences:v1";
  const clip = { name: "short.wav", data: "AAAA" };
  values.set(key, JSON.stringify({ feedbackSound: { enabled: true, volume: .5, clips: { message: clip } } }));
  readRoomPreferences().feedbackSound.clips!.message!.name = "first edit";
  readRoomPreferences("feedbackSound").clips!.message!.name = "second edit";
  expect(readRoomPreferences().feedbackSound.clips?.message).toEqual(clip);
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("quota full"); });
  expect(saveRoomPreferences({ pictureFit: "cover" })).toBe(false);
  expect(readRoomPreferences().pictureFit).toBe("contain");
  values.set(key, JSON.stringify({ pictureFit: "fill" }));
  expect(readRoomPreferences().pictureFit).toBe("fill");
  values.delete(key);
  expect(readRoomPreferences().pictureFit).toBe("contain");
});

it("defaults to Minimal without saving a choice until the viewer selects a layout", () => {
  const values = storage();
  expect(saveRoomPreferences({ feedbackSound: { enabled: true, volume: .5 } })).toBe(true);
  expect(readRoomPreferences().roomLayout).toBeUndefined();
  expect(JSON.parse(values.get("piik:room-preferences:v1")!)).not.toHaveProperty("roomLayout");
  expect(DEFAULT_ROOM_LAYOUT).toBe("minimal");
  for (const layout of ["minimal", "full", "minimal"] as const) {
    expect(saveRoomPreferences({ roomLayout: layout })).toBe(true);
    expect(saveRoomPreferences({ overlayEnabled: true })).toBe(true);
    expect(readRoomPreferences().roomLayout).toBe(layout);
    expect(JSON.parse(values.get("piik:room-preferences:v1")!).roomLayout).toBe(layout);
  }
});

it("stores only what someone chose, so a later default still arrives", () => {
  const values = storage();
  const written = () => JSON.parse(values.get("piik:room-preferences:v1")!);
  expect(saveRoomPreferences({ pictureFit: "contain" })).toBe(true);
  expect(written()).toEqual({ pictureFit: "contain" });
  expect(saveRoomPreferences(({ voiceListeningVolume }) => ({ voiceListeningVolume: voiceListeningVolume / 2 }))).toBe(true);
  expect(written()).toEqual({ pictureFit: "contain", voiceListeningVolume: .5 });
  expect(readRoomPreferences()).toMatchObject({ pictureFit: "contain", voiceListeningVolume: .5, previewAutoPause: true });
});

it.each(["workspace", "quick"])("retires the %s layout while retaining independent preferences", retired => {
  const values = storage();
  const key = "piik:room-preferences:v1";
  const retained = { roomListFolded: true, pictureFit: "cover", voiceListeningVolume: .6 };
  values.set(key, JSON.stringify({ interfaceLayout: retired, sharingView: true, ...retained }));
  expect(readRoomPreferences()).toMatchObject(retained);
  expect(readRoomPreferences().roomLayout).toBeUndefined();
  expect(saveRoomPreferences({ roomLayout: "minimal" })).toBe(true);
  const written = JSON.parse(values.get(key)!);
  expect(written).toMatchObject({ ...retained, roomLayout: "minimal" });
  expect(written).not.toHaveProperty("interfaceLayout");
  expect(written).not.toHaveProperty("sharingView");
});

it("keeps a person's on-screen gamepad and leaves a damaged one to its defaults", () => {
  const values = storage();
  const previous = { roomLayout: "minimal", pictureFit: "cover", remoteTouchMode: "trackpad" };
  values.set("piik:room-preferences:v1", JSON.stringify(previous));
  expect(readRoomPreferences()).toMatchObject({
    ...previous, remotePad: { shown: false, mode: "gamepad", layouts: {} },
  });

  const control = { id: "KeyE", side: "right" as const, x: 1.2, y: 3, size: 1.2 };
  const remotePad = { shown: true, mode: "keyboard" as const, opacity: .5, layouts: { "keyboard-wide": [control] } };
  expect(saveRoomPreferences({ remotePad })).toBe(true);
  expect(saveRoomPreferences({ remotePad: { ...remotePad, opacity: 0 } })).toBe(false);
  expect(saveRoomPreferences({ remotePad: { ...remotePad, layouts: { "keyboard-wide": [control, control] } } })).toBe(false);
  expect(readRoomPreferences()).toMatchObject({ ...previous, remotePad });

  values.set("piik:room-preferences:v1", JSON.stringify({ ...previous, remotePad: { shown: "yes" } }));
  expect(readRoomPreferences()).toMatchObject({ ...previous, remotePad: { shown: false } });
});

it("rejects malformed saved data and invalid patches while retaining useful defaults", () => {
  const values = storage();
  const defaults = readRoomPreferences();
  saveRoomPreferences({ remoteTouchMode: "trackpad" });
  const [key] = [...values.keys()];
  saveRoomPreferences(JSON.parse('{"remoteTouchMode":"off"}'));
  expect(readRoomPreferences().remoteTouchMode).toBe("trackpad");
  for (const raw of ["{", "null", JSON.stringify({ overlayAppearance: { scale: 100, opacity: 0 } }), JSON.stringify({ remoteTouchMode: "unknown" })]) {
    values.set(key, raw);
    expect(readRoomPreferences()).toEqual(defaults);
  }
});

it("restores the on-screen chat choice when the page loads again", async () => {
  storage();
  const chosen = { enabled: true, scale: 1.3, opacity: .4, speed: .8, colorBySender: true };
  setChatOverlay(chosen);
  vi.resetModules();
  const reloaded = await import("../src/client/lib/chat-overlay");
  expect(reloaded.chatOverlay).not.toBe(chatOverlay);
  expect(reloaded.chatOverlay()).toEqual(chosen);
});

it("keeps room tools working when Browser storage is unavailable", () => {
  vi.stubGlobal("window", { get localStorage() { throw new Error("storage denied"); } });
  expect(readRoomPreferences()).toMatchObject({ pictureFit: "contain", remoteTouchMode: "direct" });
  expect(() => saveRoomPreferences({ keyboardPage: "symbols" })).not.toThrow();
  setChatOverlay({ enabled: true, scale: 1.2, opacity: .5 });
  expect(chatOverlay()).toMatchObject({ enabled: true, scale: 1.2, opacity: .5 });
});

it("stores a decoded custom sound and keeps it when a persistent write fails", async () => {
  storage();
  vi.stubGlobal("OfflineAudioContext", class {
    async decodeAudioData() { return { duration: 3.1 }; }
  });
  const file = new File([new Uint8Array(384_044)], "chime.wav", { type: "audio/wav" });
  const clip = await validateCustomFeedbackClip(file);
  expect(saveRoomPreferences({ feedbackSound: { enabled: true, volume: .6, clips: { message: clip } } })).toBe(true);
  saveRoomPreferences({ pictureFit: "cover" });
  expect(readRoomPreferences().feedbackSound).toEqual({ enabled: true, volume: .6, clips: { message: clip } });
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("quota full"); });
  expect(saveRoomPreferences({ feedbackSound: { enabled: true, volume: .6, clips: {} } })).toBe(false);
  expect(readRoomPreferences().feedbackSound.clips?.message).toEqual(clip);
});

it("defaults feedback sounds on at 70% volume and supports all four cue groups compatibly", () => {
  const values = storage();
  expect(readRoomPreferences("feedbackSound")).toEqual({ enabled: true, volume: 0.7 });
  const key = "piik:room-preferences:v1";
  // Existing saved preferences with only message/throw keys remain valid.
  values.set(key, JSON.stringify({ feedbackSound: { enabled: false, volume: 0.5, muted: { throw: true } } }));
  expect(readRoomPreferences("feedbackSound")).toEqual({ enabled: false, volume: 0.5, muted: { throw: true } });

  const clip = { name: "cue.wav", data: "AAAA" };
  expect(saveRoomPreferences({
    feedbackSound: {
      enabled: true,
      volume: 0.8,
      muted: { message: false, reaction: true, throw: false, voice: true },
      clips: { message: clip, reaction: clip, throw: clip, voice: clip },
    },
  })).toBe(true);
  expect(readRoomPreferences("feedbackSound")).toEqual({
    enabled: true,
    volume: 0.8,
    muted: { message: false, reaction: true, throw: false, voice: true },
    clips: { message: clip, reaction: clip, throw: clip, voice: clip },
  });
});


it("adds the microphone mode to stored preferences that predate it, as open microphone", () => {
  const values = storage();
  const key = "piik:room-preferences:v1";
  const previous = { voiceInput: { deviceId: "saved", volume: .8, processing: "off" }, voiceListeningVolume: 1.4, pictureFit: "cover" };
  values.set(key, JSON.stringify(previous));
  expect(readRoomPreferences()).toMatchObject({ ...previous, voiceTransmission: { mode: "open", activationThreshold: -40 } });
  expect(saveRoomPreferences({ voiceTransmission: { mode: "activity", activationThreshold: -52 } })).toBe(true);
  expect(readRoomPreferences()).toMatchObject({ ...previous, voiceTransmission: { mode: "activity", activationThreshold: -52 } });
  // A value this version cannot use falls back on its own, keeping the other choices.
  values.set(key, JSON.stringify({ ...previous, voiceTransmission: { mode: "whisper", activationThreshold: -52 } }));
  expect(readRoomPreferences()).toMatchObject({ ...previous, voiceTransmission: { mode: "open", activationThreshold: -40 } });
});

it.each([
  [{ voiceProcessing: true }, "standard"],
  [{ voiceProcessing: true, strongerSuppression: true }, "enhanced"],
  [{ voiceProcessing: false, strongerSuppression: true }, "off"],
])("reads the two stored noise reduction switches %o as %s", (switches, processing) => {
  storage().set("piik:room-preferences:v1", JSON.stringify({ voiceInput: { deviceId: "saved", volume: .8, ...switches } }));
  expect(readRoomPreferences("voiceInput")).toEqual({ deviceId: "saved", volume: .8, processing });
});

it("keeps voice shortcuts stored before the talk binding existed, and stores it once chosen", () => {
  const values = storage();
  const key = "piik:room-preferences:v1";
  const microphone = { key: "Q", ctrl: true, alt: false, shift: true, meta: false };
  values.set(key, JSON.stringify({ voiceShortcuts: { microphone, listening: null } }));
  expect(readRoomPreferences().voiceShortcuts).toEqual({ microphone, listening: null });
  expect(saveRoomPreferences({ voiceShortcuts: { microphone, listening: null, talk: { ...microphone, key: "T" } } })).toBe(true);
  expect(readRoomPreferences().voiceShortcuts.talk).toEqual({ ...microphone, key: "T" });
  expect(saveRoomPreferences({ voiceShortcuts: { microphone, listening: null, talk: null } })).toBe(true);
  expect(readRoomPreferences().voiceShortcuts.talk).toBeNull();
});

it("clears a stored stop chord without losing other voice choices", () => {
  const values = storage();
  const key = "piik:room-preferences:v1";
  const reserved = { key: "F10", ctrl: true, alt: true, shift: true, meta: true };
  const listening = { key: "F9", ctrl: true, alt: false, shift: true, meta: false };
  values.set(key, JSON.stringify({ voiceShortcuts: { microphone: reserved, listening, talk: null } }));
  expect(readRoomPreferences("voiceShortcuts")).toEqual({ microphone: null, listening, talk: null });

  values.set(key, JSON.stringify({ voiceShortcuts: { microphone: reserved, listening } }));
  expect(voiceShortcutsWithDefaults(false, readRoomPreferences("voiceShortcuts"))).toEqual({
    microphone: null, listening, talk: { ...listening, key: "V" },
  });
});

it("persists the total screen buffer target independently, including zero and automatic", () => {
  storage();
  expect(readRoomPreferences().screenBufferTargetMs).toBeNull();
  for (const target of [300, 0, 4000, null]) {
    expect(saveRoomPreferences({ screenBufferTargetMs: target })).toBe(true);
    expect(readRoomPreferences().screenBufferTargetMs).toBe(target);
  }
  expect(saveRoomPreferences({ screenBufferTargetMs: 4001 })).toBe(false);
  expect(readRoomPreferences().screenBufferTargetMs).toBeNull();
});

it("keeps another window's imported clip when a mounted session changes volume", async () => {
  const values = storage();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: window.localStorage, location: new URL("https://channel.test/") }));
  vi.stubGlobal("WebSocket", class { static OPEN = 1; readyState = 0; close() {} });
  const { ChannelSession } = await import("../src/client/channel/session");
  vi.stubGlobal("location", window.location);
  vi.stubGlobal("history", { state: null });
  const oldWindow = new ChannelSession();
  oldWindow.start();
  vi.resetModules();
  const second = await import("../src/client/lib/room-preferences");
  const clip = { name: "short.wav", data: "AAAA" };
  second.saveRoomPreferences({ feedbackSound: { enabled: false, volume: 1, clips: { message: clip } } });
  oldWindow.setFeedbackSound({ volume: .3 });
  expect(second.readRoomPreferences("feedbackSound")).toMatchObject({ volume: .3, clips: { message: clip } });
  const key = "piik:room-preferences:v1";
  values.set(key, JSON.stringify({ ...JSON.parse(values.get(key)!), remoteTouchMode: "bad" }));
  expect(second.readRoomPreferences("feedbackSound").clips?.message).toEqual(clip);
  second.saveRoomPreferences({ feedbackSound: { enabled: false, volume: .7 } });
  window.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea: window.localStorage }));
  expect(oldWindow.getSnapshot().feedbackSound.volume).toBe(.7);
  oldWindow.close();
  second.saveRoomPreferences({ feedbackSound: { enabled: false, volume: .2 } });
  oldWindow.start();
  expect(oldWindow.getSnapshot().feedbackSound.volume).toBe(.2);
  oldWindow.close();
});

it("saves only the edited voice field and keeps what another window chose", async () => {
  storage();
  vi.stubGlobal("location", Object.assign(window, { location: new URL("https://channel.test/") }).location);
  vi.stubGlobal("history", { state: null });
  const { ChannelSession } = await import("../src/client/channel/session");
  const session = new ChannelSession();
  saveRoomPreferences({ voiceInput: { deviceId: "headset", volume: 1, processing: "enhanced" }, voiceTransmission: { mode: "push", activationThreshold: -40 } });
  session.setInputVolume(.8);
  session.setActivationThreshold(-52);
  expect(readRoomPreferences()).toMatchObject({ voiceInput: { deviceId: "headset", volume: .8, processing: "enhanced" },
    voiceTransmission: { mode: "push", activationThreshold: -52 } });
  // This page keeps showing what its own microphone does.
  expect(session.getSnapshot()).toMatchObject({ voiceInput: { deviceId: "", volume: .8, processing: "standard" },
    voiceTransmission: { mode: "open", activationThreshold: -52 } });
  await session.configureVoiceInput({ processing: "off" });
  expect(readRoomPreferences("voiceInput")).toEqual({ deviceId: "headset", volume: .8, processing: "off" });
  session.close();
});

it("keeps page-local input choices while the next session restores each field's latest completed write", async () => {
  storage();
  vi.stubGlobal("location", Object.assign(window, { location: new URL("https://channel.test/") }).location);
  vi.stubGlobal("history", { state: null });
  const { ChannelSession } = await import("../src/client/channel/session");
  const left = new ChannelSession(), right = new ChannelSession();
  try {
    await right.configureVoiceInput({ processing: "enhanced" });
    await left.configureVoiceInput({ deviceId: "usb" });
    left.setInputVolume(.45);
    right.setInputVolume(.8);
    await left.setMicrophoneMode("push");
    right.setActivationThreshold(-48);
    expect(left.getSnapshot().voiceInput).toEqual({ deviceId: "usb", processing: "standard", volume: .45 });
    expect(right.getSnapshot().voiceInput).toEqual({ deviceId: "", processing: "enhanced", volume: .8 });
    const restored = new ChannelSession();
    try {
      expect(restored.getSnapshot()).toMatchObject({ voiceInput: { deviceId: "usb", processing: "enhanced", volume: .8 },
        voiceTransmission: { mode: "push", activationThreshold: -48 } });
    } finally { restored.close(); }
  } finally { left.close(); right.close(); }
});
