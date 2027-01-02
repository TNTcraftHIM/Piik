import { QUALITY_PROFILES } from "../src/client/media/quality";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { afterEach, expect, test, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { useChannelVoiceShortcuts, useVoiceShortcuts } from "../src/client/channel/use-voice-shortcuts";
import type { ChannelController } from "../src/client/channel/types";
import { ChannelApp, channelAppDiscovery } from "../src/client/channel/app-link";
import { NATIVE_PAGE_METADATA_PREFIX_BYTES, NATIVE_PAGE_READ_BYTES, nativePageStateSchema } from "../src/client/native/wire";
import { AppPageMedia, waitForWatchMedia } from "../src/client/channel/watch-media";
import { AppPage } from "../src/client/channel/app-link";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { observeWatchSources } from "../src/client/channel/watch-page-media";
import { exportBrowserDebug } from "../src/client/lib/debug";

class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: ((event: CloseEvent) => void) | null;
  constructor() { Socket.current = this; }
  send(value: string) { this.sent.push(JSON.parse(value)); }
  receive(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  reply(result: unknown) { this.receive({ id: this.sent.at(-1)!.id, result }); }
  close() { this.readyState = 3; this.onclose?.(new CloseEvent("close")); }
}
afterEach(() => vi.unstubAllGlobals());
async function setup(backgroundVoiceShortcuts = false, receiveVoiceShortcuts = false) {
  vi.stubGlobal("WebSocket", Socket);
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793, pagePlayer: true, backgroundVoiceShortcuts }, "site", "user", "credential", "Me", {
    onClose: () => {}, onCaptureState: () => {}, canReceiveVoiceShortcut: () => receiveVoiceShortcuts,
  });
  const socket = Socket.current;
  socket.onopen?.(); socket.reply({ sessionId: crypto.randomUUID() }); await app.ready;
  return { app, socket };
}

test.each([[1, 1], [3, 2]] as const)("App advertising %i preview slots uses %i and recovers after a long data URL", async (previewConcurrency, limit) => {
  const { app, socket } = await setup();
  try {
    const sources = Array.from({ length: 4 }, (_, i) => ({ kind: "display" as const, sourceId: String(i + 1), title: "Test" }));
    const catalog = app.sources();
    await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("targets"));
    socket.reply({ sources, previewConcurrency, codecs: ["vp8"], softwareEncodingCodecs: ["vp8"],
      videoAdaptation: true, processAudio: false, processAudioExclusion: false, systemAudio: false, captureBorderControl: false });
    const targets = (await catalog).sources;
    const pending = targets.slice(0, 3).map(target => app.preview(target));
    const requests = () => socket.sent.filter(command => command.type === "preview");
    // The page bounds the encoded URL. Both 65536 and 65538 bytes occupy the last allowed Base64 block.
    const jpeg = (bytes: number) => "data:image/jpeg;base64," + btoa("a".repeat(bytes));
    const replies = [jpeg(65536), jpeg(65538), jpeg(65539)];
    for (const [index, result] of replies.entries()) {
      expect(requests()).toHaveLength(Math.min(index + limit, replies.length));
      socket.receive({ id: requests()[index]!.id, result });
      await expect(pending[index]).resolves.toBe(index === 2 ? null : result);
    }
    const next = app.preview(targets[3]!);
    expect(requests()).toHaveLength(4);
    const image = "data:image/jpeg;base64,/9j/2Q==";
    socket.reply(image);
    await expect(next).resolves.toBe(image);
  } finally { app.close(); }
});

test("Windows capture unavailability belongs to one successful App catalog", async () => {
  const { app, socket } = await setup();
  try {
    const catalog = { sources: [], codecs: ["vp8"], softwareEncodingCodecs: ["vp8"], activationURL: "piik://app",
      videoAdaptation: true, processAudio: true, processAudioExclusion: true, systemAudio: true, captureBorderControl: false };
    const target = { kind: "display" as const, sourceId: "1", title: "Fixture" };
    for (const result of [{ ...catalog, windowsCaptureUnavailable: true }, { ...catalog, sources: [target] }]) {
      const index = socket.sent.length;
      const pending = app.sources();
      await vi.waitFor(() => expect(socket.sent[index]?.type).toBe("targets"));
      socket.reply(result);
      expect(await pending).toEqual(result);
      const preview = app.preview(target);
      if (result.sources.length) {
        expect(socket.sent.at(-1)?.type).toBe("preview");
        socket.reply(null);
      } else {
        expect(socket.sent.at(-1)?.type).toBe("targets");
      }
      await expect(preview).resolves.toBeNull();
    }
  } finally { app.close(); }
});

test("a picker crash stops new work but keeps an in-flight image from the current catalog", async () => {
  const { app, socket } = await setup();
  const catalog = async () => {
    const pending = app.sources();
    await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("targets"));
    socket.reply({ sources: Array.from({ length: 4 }, (_, i) => ({
      kind: "window", sourceId: String(i + 1), pid: 1, creationTime: "1", title: "Fixture",
    })), previewConcurrency: 2, codecs: ["vp8"], softwareEncodingCodecs: ["vp8"],
      videoAdaptation: true, processAudio: false, processAudioExclusion: false, systemAudio: false, captureBorderControl: false });
    return (await pending).sources;
  };
  const requests = () => socket.sent.filter(command => command.type === "preview");
  const image = "data:image/jpeg;base64,/9j/2Q==";
  try {
    const sources = await catalog();
    const pending = sources.map(target => app.preview(target));
    expect(requests()).toHaveLength(2);
    socket.receive({ id: requests()[0]!.id, error: "capture_failed" });
    await expect(pending[0]).resolves.toBeNull();
    expect(requests()).toHaveLength(3);
    socket.receive({ id: requests()[1]!.id, error: "capture_picker_unavailable" });
    await expect(pending[1]).resolves.toBeNull();
    expect(requests()).toHaveLength(3);
    socket.receive({ id: requests()[2]!.id, result: image });
    await expect(Promise.all(pending)).resolves.toEqual([null, null, image, null]);
    const previous = app.preview((await catalog())[0]!);
    const current = app.preview((await catalog())[0]!);
    expect(requests()).toHaveLength(5);
    socket.receive({ id: requests()[3]!.id, result: image });
    socket.receive({ id: requests()[4]!.id, result: image });
    await expect(Promise.all([previous, current])).resolves.toEqual([null, image]);
  } finally { app.close(); }
});

test("only authenticated hello binds diagnostics across endpoint changes on the same control socket", async () => {
  vi.stubGlobal("WebSocket", Socket);
  const diagnosticInstance = crypto.randomUUID();
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793 }, "site", "user", "credential", "Me",
    { onClose: () => {}, onCaptureState: () => {} });
  const socket = Socket.current, target = app.diagnosticTarget;
  expect(target.diagnosticInstance).toBeUndefined();
  socket.onopen?.();
  socket.reply({ sessionId: crypto.randomUUID(), diagnosticInstance });
  await app.ready;
  try {
    expect(target.diagnosticInstance).toBe(diagnosticInstance);
    expect(target.signal.aborted).toBe(false);
    socket.receive({ type: "native_endpoint", sessionId: null });
    expect(app.admittedEndpoint).toBeNull();
    const next = crypto.randomUUID();
    socket.receive({ type: "native_endpoint", sessionId: next, diagnosticInstance: crypto.randomUUID() });
    expect(app.admittedEndpoint).toBe(next);
    const endpoint = app.localEndpoint();
    socket.reply({ sessionId: next });
    await expect(endpoint).resolves.toBe(next);
    expect(app.diagnosticTarget).toBe(target);
    expect(target.diagnosticInstance).toBe(diagnosticInstance);
    expect(JSON.stringify([target, socket.sent])).not.toContain(diagnosticInstance);
    expect(await exportBrowserDebug({ includeNetworkAddresses: true })).not.toContain(diagnosticInstance);
  } finally { app.close(); }
  expect(target.signal.aborted).toBe(true);

  const { app: legacy } = await setup();
  try {
    expect(legacy.connected).toBe(true);
    expect(legacy.diagnosticTarget.diagnosticInstance).toBeUndefined();
    expect(legacy.diagnosticTarget.signal).not.toBe(target.signal);
  } finally { legacy.close(); }
});

test("clean App close sends a pending terminal receiver observation on its original socket", async () => {
  const { app, socket } = await setup();
  const pairId = crypto.randomUUID(), flowId = crypto.randomUUID();
  let complete!: () => void;
  const stats = new Promise<void>(resolve => { complete = resolve; });
  app.retainReceiverStats(stats.then(() => app.recordReceiver(pairId, flowId, {
    stage: "inbound_stats", kind: "video", bytesReceived: 0, framesDecoded: 0,
  })));
  app.close();
  expect(socket.readyState).toBe(Socket.OPEN);
  complete();
  await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("receiver_observation"));
  expect(socket.readyState).toBe(Socket.OPEN);
  expect(socket.sent.at(-1)).toMatchObject({ type: "receiver_observation", pairId, flowId,
    observation: { stage: "inbound_stats", kind: "video", bytesReceived: 0, framesDecoded: 0 } });
  socket.reply(null);
  await vi.waitFor(() => expect(socket.readyState).toBe(3));
});

test("draining terminal receiver stats retires App control immediately and closes the socket once", async () => {
  const { app, socket } = await setup(true, true);
  const publicationId = crypto.randomUUID(), captureId = crypto.randomUUID();
  const start = app.prepareCapture(publicationId, "room", { target: { kind: "display", sourceId: "1", title: "Test" },
    audio: true, showCaptureBorder: false, profile: QUALITY_PROFILES["1080p30"], codecMode: "vp8", encodingExecution: "auto" });
  socket.reply({ captureId, sessionId: crypto.randomUUID(), codec: "vp8" });
  await start;
  const commit = app.commitCapture(publicationId, captureId);
  socket.reply(null);
  await commit;
  const shortcut = vi.fn();
  app.backgroundVoiceShortcuts!.subscribe(shortcut);
  const close = vi.spyOn(socket, "close");
  const stats = app.recordReceiver(crypto.randomUUID(), crypto.randomUUID(), { stage: "inbound_stats", kind: "video" });
  const observation = socket.sent.at(-1)!;
  const audio = app.setSourceAudio(publicationId, 128_000, 0);
  const limit = app.setCaptureDirectLimit(publicationId, 2);
  const edits = socket.sent.slice(-2);
  const outcomes = Promise.all([audio, limit].map(edit => edit.then(() => "applied", error => error.message)));
  app.close();
  app.close();
  socket.receive({ type: "voice_shortcut", action: "toggle_microphone", activatedAtMs: Date.now() });
  for (const request of edits) socket.receive({ id: request.id, result: null });
  expect(await outcomes).toEqual(["app_disconnected", "app_disconnected"]);
  expect(shortcut).not.toHaveBeenCalled();
  expect(app.connected).toBe(false);
  await expect(app.sourceMicrophones()).rejects.toThrow("app_disconnected");
  expect(socket.sent.at(-1)).toBe(edits.at(-1));
  expect(close).not.toHaveBeenCalled();
  socket.receive({ id: observation.id, result: null });
  await stats;
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
});

test("App request failures remain in diagnostic exports when the caller handles them", async () => {
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("navigator", { userAgent: "fixture", language: "en", onLine: true });
  const { app, socket } = await setup();
  try {
    const current = { sessionId: crypto.randomUUID(), relayOverride: null, seq: 0, minValidSeq: 0, retained: null };
    const error = "could not create temporary file (os error 5)";
    const writing = app.setRelayCapacity(current, 3);
    const command = socket.sent.at(-1)!;
    const rejected = expect(writing).rejects.toThrow(error);
    socket.receive({ id: command.id, error });
    await rejected;
    for (const includeNetworkAddresses of [false, true]) {
      const report = JSON.parse(await exportBrowserDebug({ includeNetworkAddresses }));
      expect(report.events.filter((event: { details: { requestId?: string } }) => event.details.requestId === command.id))
        .toEqual([expect.objectContaining({ scope: "native", event: "request-failed", details: {
          requestId: command.id, commandKind: "relay_capacity", error: { name: "Error", message: error },
        } })]);
    }
    const retry = app.setRelayCapacity(current, 3);
    const successId = socket.sent.at(-1)!.id;
    socket.reply({ ...current, relayOverride: 3, seq: 1 });
    expect((await retry).relayOverride).toBe(3);
    const report = JSON.parse(await exportBrowserDebug());
    expect(report.events.some((event: { details: { requestId?: string } }) => event.details.requestId === successId)).toBe(false);
  } finally { app.close(); }
});

test("App authentication failures export the operation without its credentials or user content", async () => {
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("navigator", { userAgent: "fixture", language: "en", onLine: true });
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "PRIVATE-APP-TOKEN", port: 8793 }, "PRIVATE-SITE-ID", "PRIVATE-USER-ID", "PRIVATE-CREDENTIAL", "PRIVATE-DISPLAY-NAME", {
    onClose: () => {}, onCaptureState: () => {},
  });
  const socket = Socket.current;
  try {
    const rejected = expect(app.ready).rejects.toThrow("permission_denied");
    socket.onopen?.();
    const requestId = socket.sent.at(-1)!.id;
    socket.receive({ id: requestId, error: "permission_denied" });
    await rejected;
    for (const includeNetworkAddresses of [false, true]) {
      const exported = await exportBrowserDebug({ includeNetworkAddresses });
      const report = JSON.parse(exported);
      expect(report.events.filter((event: { details: { requestId?: string } }) => event.details.requestId === requestId))
        .toEqual([expect.objectContaining({ scope: "native", event: "request-failed", details: {
          requestId, commandKind: "hello", error: { name: "Error", code: "permission_denied" },
        } })]);
      for (const secret of ["PRIVATE-APP-TOKEN", "PRIVATE-SITE-ID", "PRIVATE-USER-ID", "PRIVATE-CREDENTIAL", "PRIVATE-DISPLAY-NAME"])
        expect(exported).not.toContain(secret);
    }
  } finally { app.close(); }
});

test.each(["disconnect", "send", "timeout", "cancel", "Native cancel"] as const)("App request diagnostics distinguish %s from success", async outcome => {
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("navigator", { userAgent: "fixture", language: "en", onLine: true });
  const { app, socket } = await setup();
  const cancel = new AbortController();
  const error = outcome === "disconnect" ? "app_disconnected" : outcome === "timeout" ? "page_player_timeout" : "send_failed";
  const send = outcome === "send" ? vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error(error); }) : undefined;
  try {
    const reading = app.relayCapacity(cancel.signal);
    const requestId = [...(app as unknown as { requests: Map<string, unknown> }).requests.keys()].at(-1)!;
    const cancelled = outcome === "cancel" || outcome === "Native cancel";
    const rejected = cancelled ? expect(reading).rejects.toMatchObject({ name: "AbortError" }) : expect(reading).rejects.toThrow(error);
    if (outcome === "disconnect") socket.close();
    else if (outcome === "cancel") cancel.abort();
    else if (outcome !== "send") socket.receive({ id: requestId, error: outcome === "Native cancel" ? "capture_cancelled" : error });
    await rejected;
    const report = JSON.parse(await exportBrowserDebug());
    const events = report.events.filter((event: { details: { requestId?: string } }) => event.details.requestId === requestId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ scope: "native", event: cancelled ? "request-cancelled" : "request-failed",
      details: { requestId, commandKind: "relay_capacity" } });
    if (cancelled) expect(events[0].details).not.toHaveProperty("error");
    else expect(events[0].details.error.code).toBe(error);
    expect((app as unknown as { requests: Map<string, unknown> }).requests.size).toBe(0);
    socket.receive({ id: requestId, result: { sessionId: crypto.randomUUID(), relayOverride: null, seq: 0, minValidSeq: 0, retained: null } });
    const late = JSON.parse(await exportBrowserDebug());
    expect(late.events.filter((event: { details: { requestId?: string } }) => event.details.requestId === requestId)).toHaveLength(1);
  } finally { send?.mockRestore(); app.close(); }
});
test("explicit Native stop retains controls through rejection and follows rebound", async () => {
  const { app, socket } = await setup();
  const old = crypto.randomUUID(), next = crypto.randomUUID(), captureId = crypto.randomUUID();
  try {
    const start = app.prepareCapture(old, "room", { target: { kind: "display", sourceId: "1", title: "Test" },
      audio: false, showCaptureBorder: false, profile: QUALITY_PROFILES["1080p30"], codecMode: "vp8", encodingExecution: "auto" });
    socket.reply({ captureId, sessionId: crypto.randomUUID(), codec: "vp8" });
    await start;
    const commit = app.commitCapture(old, captureId);
    socket.reply(null);
    await commit;
    const event = { type: "capture_rebound", previousPublicationId: old, publicationId: next, captureId,
      sessionId: crypto.randomUUID(), roomId: "room" };
    socket.receive({ ...event, captureId: crypto.randomUUID() });
    expect(app.captureId(old)).toBe(captureId);
    const rejected = app.stopCapture(old);
    socket.receive({ id: socket.sent.at(-1)!.id, error: "unsupported" });
    await expect(rejected).rejects.toThrow("unsupported");
    expect(socket.sent.some(command => command.type === "stop_capture")).toBe(false);
    expect(app.captureId(old)).toBe(captureId);
    const stop = app.stopCapture(old);
    expect(socket.sent.at(-1)).toEqual({ id: expect.any(String), type: "stop_selected_capture", captureId });
    socket.receive(event);
    expect(app.captureId(old)).toBeUndefined();
    expect(app.captureId(next)).toBe(captureId);
    socket.reply(null);
    await expect(stop).resolves.toBe(next);
    expect(app.screens.size).toBe(0);
  } finally { app.close(); }
});

async function openPage(app: ChannelApp, socket: Socket) {
  const opening = app.preparePage("https://video.test/page", vi.fn(), new AbortController().signal);
  socket.reply({ pageId: socket.sent.at(-1)!.pageId });
  return opening;
}

test("picker focus preserves the playback placement and explicit window playback waits for Native", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const picker = page.focus();
    socket.reply(null); await picker;
    expect(page.separateWindow).toBe(false);
    const opening = page.showInWindow();
    expect(page.separateWindow).toBe(false);
    socket.reply(null); await opening;
    expect(page.separateWindow).toBe(true);
    const refocus = page.focus();
    socket.reply(null); await refocus;
    expect(page.separateWindow).toBe(true);
    page.showInRoom();
    expect(page.separateWindow).toBe(false);
  } finally { app.close(); }
});
const state = { position: 12, paused: false, rate: 1, duration: null, readyState: 4, ended: false, buffered: [[0, 60]] as [number, number][] };

test("background voice shortcuts accept small clock differences and discard delayed or far-future events", async () => {
  vi.stubGlobal("WebSocket", Socket);
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793, backgroundVoiceShortcuts: true }, "site", "user", "credential", "Me", {
    onClose: () => {}, onCaptureState: () => {}, canReceiveVoiceShortcut: () => true,
  });
  const socket = Socket.current;
  socket.onopen?.(); socket.reply({ sessionId: crypto.randomUUID() }); await app.ready;
  const listener = vi.fn();
  const unsubscribe = app.backgroundVoiceShortcuts!.subscribe(listener);
  const now = 1_795_326_377_608;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    socket.receive({ type: "voice_shortcut", action: "toggle_microphone", activatedAtMs: now + 1, device: "keyboard" });
    socket.receive({ type: "voice_shortcut", action: "toggle_listening", activatedAtMs: now });
    socket.receive({ type: "voice_shortcut", action: "toggle_microphone", activatedAtMs: now - 1_450 });
    socket.receive({ type: "voice_shortcut", action: "toggle_listening", activatedAtMs: now + 10_000 });
    expect(listener.mock.calls).toEqual([["microphone"], ["listening"]]);
  } finally { clock.mockRestore(); unsubscribe(); app.close(); }
});

test("background voice shortcuts send the App only the toggles it registers", async () => {
  const { app, socket } = await setup(true);
  try {
    const binding = (key: string) => ({ key, ctrl: true, alt: false, shift: true, meta: false });
    const bindings = { microphone: binding("M"), listening: null, talk: binding("V") };
    const configured = app.backgroundVoiceShortcuts!.configure(bindings);
    expect(socket.sent.at(-1)).toEqual({ type: "voice_shortcuts", id: socket.sent.at(-1)!.id, enabled: true, microphone: binding("M"), listening: null });
    socket.reply({ microphone: "registered", listening: "unbound" });
    await configured;
  } finally { app.close(); }
});

function voiceShortcutPage() {
  const surface = () => {
    const view = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
    const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: view, hasFocus: () => !!doc.activeElement,
      activeElement: null as { nodeType: number; closest(selector: string): boolean } | null });
    return Object.assign(view, { document: doc });
  };
  const page = surface(), panel = surface();
  const pip = Object.assign(new EventTarget(), { window: null as typeof panel | null });
  Object.assign(page, { top: page, isSecureContext: true, documentPictureInPicture: pip });
  vi.stubGlobal("window", page); vi.stubGlobal("document", page.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument: page.document });
  const root = createRoot(container as unknown as HTMLElement);
  return { page, panel, pip, root };
}

async function replyToVoiceRegistration(socket: Socket, bound: boolean) {
  const binding = (key: string) => bound ? expect.objectContaining({ key }) : null;
  expect(socket.sent.at(-1)).toMatchObject({ type: "voice_shortcuts", enabled: true, microphone: binding("M"), listening: binding("D") });
  await act(async () => socket.reply({ microphone: bound ? "registered" : "unbound", listening: bound ? "registered" : "unbound" }));
}

test("native voice bindings yield to text and remote input in the focused page or PiP window", async () => {
  const { page, panel, pip, root } = voiceShortcutPage();
  const { app, socket } = await setup(true);
  let shortcuts: ReturnType<typeof useVoiceShortcuts>;
  function Dock() { shortcuts = useVoiceShortcuts("room", () => true, app.backgroundVoiceShortcuts); return null; }
  try {
    await act(async () => root.render(createElement(Dock)));
    await act(async () => shortcuts.background.enable(true));
    await replyToVoiceRegistration(socket, true);
    for (const [view, selector] of [[page, "textarea"], [panel, ".lr-remote-input-surface"]] as const) {
      if (view === panel) { pip.window = panel; await act(async () => pip.dispatchEvent(new Event("enter"))); }
      view.document.activeElement = { nodeType: 1, closest: selectors => selectors.split(", ").includes(selector) };
      await act(async () => view.dispatchEvent(new Event("focus")));
      await replyToVoiceRegistration(socket, false);
      view.document.activeElement = null;
      await act(async () => view.dispatchEvent(new Event("blur")));
      await replyToVoiceRegistration(socket, true);
    }
  } finally { await act(async () => root.unmount()); app.close(); }
});

test("the background shortcut choice survives leaving voice, but the registration does not", async () => {
  const { page, root } = voiceShortcutPage();
  const saved = new Map<string, string>();
  Object.assign(page, { localStorage: {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  } });
  const { app, socket } = await setup(true, true);
  const toggle = vi.fn(() => true);
  const native = () => socket.receive({ type: "voice_shortcut", action: "toggle_microphone", activatedAtMs: Date.now() });
  let shortcuts!: ReturnType<typeof useChannelVoiceShortcuts>;
  function Dock({ joined, connecting }: { joined: boolean; connecting: boolean }) {
    shortcuts = useChannelVoiceShortcuts({
      sessionId: "me", state: { voice: joined ? [{ sessionId: "me" }] : [] },
      voiceTransmission: { mode: "open" }, connection: connecting ? "reconnecting" : "connected",
      voiceMicrophonePending: () => !joined, toggleVoiceShortcut: toggle, backgroundVoiceShortcuts: app.backgroundVoiceShortcuts,
    } as unknown as ChannelController);
    return null;
  }
  const render = (joined: boolean, connecting = false, key = "page") =>
    act(async () => root.render(createElement(Dock, { joined, connecting, key })));
  const registrations = () => socket.sent.filter(frame => frame.type === "voice_shortcuts").map(frame => frame.enabled);
  try {
    await render(false);
    expect(shortcuts.background).toMatchObject({ available: true, enabled: false });
    await act(async () => shortcuts.background.enable(true));
    expect(shortcuts.background).toMatchObject({ enabled: true, idle: true, pending: false });
    expect(registrations()).toEqual([]);
    await render(true);
    await replyToVoiceRegistration(socket, true);
    native();
    expect(toggle).toHaveBeenCalledOnce();
    await render(false);
    expect(shortcuts.background).toMatchObject({ enabled: true, idle: true, report: undefined });
    expect(registrations()).toEqual([true, false]);
    native();
    await render(true, true);
    expect(registrations()).toEqual([true, false]);
    await render(true);
    native();
    expect(toggle).toHaveBeenCalledOnce();
    await replyToVoiceRegistration(socket, true);
    native();
    expect(toggle).toHaveBeenCalledTimes(2);
    await render(false, false, "reopened");
    expect(shortcuts.background.enabled).toBe(true);
    expect(registrations()).toEqual([true, false, true, false]);
    await act(async () => shortcuts.background.enable(false));
    await render(true, false, "reopened-again");
    expect(shortcuts.background.enabled).toBe(false);
    expect(registrations()).toEqual([true, false, true, false]);
  } finally { await act(async () => root.unmount()); app.close(); }
});

test("an enabled site releases shortcuts on freeze and retries only for the current App registration", async () => {
  const { page, root } = voiceShortcutPage();
  const { app, socket } = await setup(true, true);
  const toggle = vi.fn(() => true);
  const native = () => socket.receive({ type: "voice_shortcut", action: "toggle_microphone", activatedAtMs: Date.now() });
  let shortcuts!: ReturnType<typeof useVoiceShortcuts>;
  function Dock({ joined }: { joined: boolean }) {
    shortcuts = useVoiceShortcuts(joined ? "session" : undefined, toggle, app.backgroundVoiceShortcuts);
    return null;
  }
  const render = (joined: boolean) => act(async () => root.render(createElement(Dock, { joined })));
  try {
    await render(true);
    await act(async () => shortcuts.background.enable(true));
    await replyToVoiceRegistration(socket, true);
    await act(async () => { page.document.dispatchEvent(new Event("freeze")); });
    expect(socket.sent.at(-1)).toMatchObject({ type: "voice_shortcuts", enabled: false });
    native();
    await render(false);
    await act(async () => { page.document.dispatchEvent(new Event("resume")); });
    await render(true);
    native();
    expect(toggle).not.toHaveBeenCalled();
    await replyToVoiceRegistration(socket, true);
    native();
    expect(toggle).toHaveBeenCalledOnce();

    const configure = vi.spyOn(app.backgroundVoiceShortcuts!, "configure");
    await render(false);
    configure.mockClear().mockRejectedValueOnce(new Error("voice_shortcuts_in_use"));
    await render(true);
    expect(shortcuts.background).toMatchObject({ enabled: true, pending: false, error: "in_use", recordReady: true });
    await render(true);
    native();
    expect(toggle).toHaveBeenCalledOnce();
    expect(configure).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); app.close(); }
});

test("native voice registration owns pending and active chords across dock targets", async () => {
  const { page, root } = voiceShortcutPage();
  const { app, socket } = await setup(true, true);
  let shortcuts: ReturnType<typeof useVoiceShortcuts>;
  const toggles = vi.fn();
  function Dock({ room }: { room: string }) {
    shortcuts = useVoiceShortcuts(room, action => { toggles(room, action); return true; }, app.backgroundVoiceShortcuts);
    return null;
  }
  const keydown = () => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "M", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, getModifierState: () => false,
    });
    page.document.dispatchEvent(event);
  };
  const native = () => socket.receive({ type: "voice_shortcut", action: "toggle_microphone", activatedAtMs: Date.now() });
  try {
    await act(async () => root.render(createElement(Dock, { room: "first" })));
    await act(async () => shortcuts.background.enable(true));
    keydown();
    await replyToVoiceRegistration(socket, true);
    native();
    keydown();
    expect(toggles.mock.calls).toEqual([["first", "microphone"]]);

    await act(async () => root.render(createElement(Dock, { room: "second" })));
    keydown();
    native();
    await replyToVoiceRegistration(socket, true);
    native();
    keydown();
    expect(toggles.mock.calls).toEqual([["first", "microphone"], ["second", "microphone"]]);

    page.document.activeElement = { nodeType: 1, closest: selectors => selectors.includes("input") };
    await act(async () => page.dispatchEvent(new Event("focus")));
    native();
    expect(toggles).toHaveBeenCalledTimes(2);
    await replyToVoiceRegistration(socket, false);
    page.document.activeElement = null;
    await act(async () => page.dispatchEvent(new Event("blur")));
    await act(async () => socket.reply({ microphone: "unavailable", listening: "registered" }));
    keydown();
    native();
    expect(toggles.mock.calls.at(-1)).toEqual(["second", "microphone"]);
    expect(toggles).toHaveBeenCalledTimes(3);
  } finally { await act(async () => root.unmount()); app.close(); }
});

test("a single key stays in the page, and with no chord to register the page holds no registration", async () => {
  const { page, root } = voiceShortcutPage();
  const { app, socket } = await setup(true, true);
  let shortcuts!: ReturnType<typeof useVoiceShortcuts>;
  const toggle = vi.fn(() => true);
  function Dock() { shortcuts = useVoiceShortcuts("room", toggle, app.backgroundVoiceShortcuts); return null; }
  page.document.activeElement = { nodeType: 1, closest: () => false };
  const single = (key: string) => ({ key, ctrl: false, alt: false, shift: false, meta: false });
  const keydown = (key: string) => page.document.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
    key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, getModifierState: () => false }));
  try {
    await act(async () => root.render(createElement(Dock)));
    await act(async () => shortcuts.background.enable(true));
    await replyToVoiceRegistration(socket, true);
    await act(async () => shortcuts.save({ microphone: single("M") }));
    expect(socket.sent.at(-1)).toMatchObject({ type: "voice_shortcuts", enabled: true, microphone: null, listening: { key: "D" } });
    // The App's reply is still pending; it will never deliver this key.
    keydown("m");
    expect(toggle.mock.calls).toEqual([["microphone"]]);
    await act(async () => socket.reply({ microphone: "unbound", listening: "registered" }));
    await act(async () => shortcuts.save({ listening: single("D") }));
    expect(socket.sent.at(-1)).toMatchObject({ type: "voice_shortcuts", enabled: false, microphone: null, listening: null });
    expect(shortcuts.background).toMatchObject({ enabled: true, pending: false, idle: false, report: undefined });
    keydown("d");
    const release = socket.sent.at(-1)!;
    await act(async () => shortcuts.save({ microphone: { ...single("M"), shift: true } }));
    expect(socket.sent.at(-1)).toBe(release);

    // Re-enable before the old lease's release reply arrives.
    await act(async () => shortcuts.reset());
    await act(async () => socket.receive({ id: release.id, result: { microphone: "unbound", listening: "unbound" } }));
    expect(shortcuts.background.pending).toBe(true);
    const native = () => socket.receive({ type: "voice_shortcut", action: "toggle_microphone", activatedAtMs: Date.now() });
    native();
    expect(toggle.mock.calls).toEqual([["microphone"], ["listening"]]);
    await replyToVoiceRegistration(socket, true);
    native();
    expect(toggle.mock.calls).toEqual([["microphone"], ["listening"], ["microphone"]]);
  } finally { await act(async () => root.unmount()); app.close(); }
});

test("page readiness rechecks events delivered before an older read reply", async () => {
  vi.useFakeTimers();
  const { app, socket } = await setup(), cancel = new AbortController();
  let ready: Promise<void> | undefined;
  try {
    const page = await openPage(app, socket);
    const candidateId = crypto.randomUUID();
    socket.receive({ type: "page_candidates", pageId: page.id, url: page.url, candidates: [{ id: candidateId, pageURL: page.url, title: "Video", url: null, duration: 60 }] });
    const selecting = page.select(candidateId); socket.reply({ ...state, readyState: 0 }); await selecting;
    ready = waitForWatchMedia(page, cancel.signal);
    void ready.catch(() => {});
    let settled = false;
    void ready.then(() => { settled = true; }, () => { settled = true; });
    const oldRead = socket.sent.at(-1)!;
    expect(oldRead.type).toBe("page_read");
    // Native can drain later samples before sending an already-captured read snapshot.
    socket.receive({ type: "page_sample", pageId: page.id, candidateId, event: "loadeddata" });
    socket.receive({ type: "page_sample", pageId: page.id, candidateId, event: "playing" });
    expect(socket.sent.filter(value => value.type === "page_read")).toHaveLength(1);
    socket.receive({ id: oldRead.id, result: { ...state, readyState: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent.filter(value => value.type === "page_read")).toHaveLength(2);
    expect(settled).toBe(false);
    socket.reply({ ...state, readyState: 1 });
    await vi.advanceTimersByTimeAsync(30000);
    expect(socket.sent.filter(value => value.type === "page_read")).toHaveLength(2);
    expect(settled).toBe(false);
    socket.receive({ type: "page_sample", pageId: page.id, candidateId, event: "loadeddata" });
    expect(socket.sent.filter(value => value.type === "page_read")).toHaveLength(3);
    socket.reply(state);
    await ready;
    socket.receive({ type: "page_sample", pageId: page.id, candidateId, event: "playing" });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent.filter(value => value.type === "page_read")).toHaveLength(3);
    expect(app.connected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { cancel.abort(); await ready?.catch(() => {}); app.close(); vi.useRealTimers(); }
});

test.each(["abort", "close", "read error", "media error"] as const)("page readiness %s discards an event queued during a read", async outcome => {
  vi.useFakeTimers();
  const { app, socket } = await setup(), cancel = new AbortController();
  try {
    const page = await openPage(app, socket), candidateId = crypto.randomUUID();
    socket.receive({ type: "page_candidates", pageId: page.id, url: page.url, candidates: [{ id: candidateId, pageURL: page.url, title: "Video", url: null, duration: 60 }] });
    const selecting = page.select(candidateId); socket.reply({ ...state, readyState: 0 }); await selecting;
    const ready = waitForWatchMedia(page, cancel.signal);
    const rejected = outcome === "abort" ? expect(ready).rejects.toMatchObject({ name: "AbortError" })
      : expect(ready).rejects.toThrow(outcome === "read error" ? "page_player_timeout" : "watch_media_failed");
    const oldRead = socket.sent.at(-1)!;
    socket.receive({ type: "page_sample", pageId: page.id, candidateId, event: "loadeddata" });
    if (outcome === "abort") cancel.abort();
    else if (outcome === "close") {
      socket.receive({ type: "page_closed", pageId: page.id });
      socket.reply(null);
    } else if (outcome === "read error") socket.receive({ id: oldRead.id, error: "page_player_timeout" });
    else socket.receive({ type: "page_sample", pageId: page.id, candidateId, event: "error" });
    // A ready result cannot override cancellation, closure or an observed failure.
    socket.receive({ id: oldRead.id, result: state });
    await rejected;
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent.filter(value => value.type === "page_read")).toHaveLength(1);
    expect(app.connected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { app.close(); vi.useRealTimers(); }
});

function mpdCatalog() {
  return { sourceId: crypto.randomUUID(), tracks: [
    { id: crypto.randomUUID(), kind: "video", label: "1080p", mimeType: "video/mp4", codec: "avc1.640028",
      language: "", role: "", width: 1920, height: 1080, bandwidth: 4000000, frameRate: 30 },
    { id: crypto.randomUUID(), kind: "audio", label: "Audio", mimeType: "audio/mp4", codec: "mp4a.40.2",
      language: "en", role: "main", width: null, height: null, bandwidth: 128000, frameRate: null },
  ] };
}

test("MPD inspection retains long display labels and propagates catalog-limit errors", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), choiceId = crypto.randomUUID(), catalog = mpdCatalog();
    catalog.tracks[0]!.label = "v".repeat(513);
    const inspecting = page.inspectMpd(choiceId, new AbortController().signal);
    expect(socket.sent.at(-1)).toMatchObject({ action: "inspect_mpd", retainCatalog: true });
    socket.reply(catalog);
    await expect(inspecting).resolves.toEqual(catalog);
    const retained = page.inspectMpd(choiceId, new AbortController().signal);
    socket.reply({ ...catalog, retainedOnStop: true });
    await expect(retained).resolves.toMatchObject({ retainedOnStop: true, sourceId: catalog.sourceId });
    const selection = { sourceId: catalog.sourceId, videoId: catalog.tracks[0]!.id, audioId: catalog.tracks[1]!.id };
    const preparing = page.prepareMedia(selection, new AbortController().signal);
    expect(socket.sent.at(-1)).toEqual({ type: "page_media_prepare_mpd", pageId: page.id, ...selection, id: expect.any(String) });
    const source = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "dash" };
    socket.reply(source);
    await expect(preparing).resolves.toEqual(source);
    const oversized = page.inspectMpd(choiceId, new AbortController().signal);
    socket.receive({ id: socket.sent.at(-1)!.id, error: "watch_resource_limit" });
    await expect(oversized).rejects.toThrow("watch_resource_limit");
    const reading = page.read(); socket.reply(state); await expect(reading).resolves.toEqual(state);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test("MPD inspection cancellation and source replacement retain opaque catalog identity", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), choiceId = crypto.randomUUID(), cancel = new AbortController();
    const inspecting = page.inspectMpd(choiceId, cancel.signal), old = socket.sent.at(-1)!;
    expect(old).toMatchObject({ type: "page_media_resource", action: "inspect_mpd", pageId: page.id, choiceId, readId: expect.any(String) });
    const cancelled = expect(inspecting).rejects.toMatchObject({ name: "AbortError" });
    cancel.abort(); await cancelled;
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_media_resource", action: "cancel", pageId: page.id, readId: old.readId });
    socket.reply(null);
    socket.receive({ id: old.id, result: mpdCatalog() });
    const fresh = mpdCatalog(), reading = page.inspectMpd(choiceId, new AbortController().signal);
    socket.reply(fresh); await expect(reading).resolves.toEqual(fresh);
    const selection = { sourceId: fresh.sourceId, videoId: fresh.tracks[0].id, audioId: fresh.tracks[1].id };
    const stale = page.prepareMedia(selection, new AbortController().signal);
    socket.receive({ id: socket.sent.at(-1)!.id, error: "watch_source_changed" });
    await expect(stale).rejects.toThrow("watch_source_changed");
    expect(socket.sent.some(value => value.type === "page_media_stop" || value.type === "page_close")).toBe(false);
    const next = mpdCatalog(), nextInspect = page.inspectMpd(choiceId, new AbortController().signal);
    socket.reply(next); await nextInspect;
    const prepare = page.prepareMedia({ sourceId: next.sourceId,
      videoId: next.tracks[0].id }, new AbortController().signal);
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_media_prepare_mpd", pageId: page.id, sourceId: next.sourceId });
    expect(socket.sent.at(-1)).not.toHaveProperty("url");
    const source = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "dash" };
    socket.reply(source); await expect(prepare).resolves.toEqual(source);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test("MPD prepare cancellation uses selection stop while closing one page preserves sibling inspection", async () => {
  const { app, socket } = await setup();
  try {
    const a = await openPage(app, socket), b = await openPage(app, socket), catalog = mpdCatalog();
    const selection = { sourceId: catalog.sourceId, videoId: catalog.tracks[0].id };
    const cancel = new AbortController(), preparing = a.prepareMedia(selection, cancel.signal), request = socket.sent.at(-1)!;
    const rejected = expect(preparing).rejects.toMatchObject({ name: "AbortError" });
    cancel.abort(); await rejected;
    const stopping = a.stopMedia(); socket.reply(null); await stopping;
    socket.receive({ id: request.id, result: { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "dash" } });
    const pendingA = a.inspectMpd(crypto.randomUUID(), new AbortController().signal), lateA = socket.sent.at(-1)!;
    const endedA = expect(pendingA).rejects.toThrow("watch_page_closed");
    const pendingB = b.inspectMpd(crypto.randomUUID(), new AbortController().signal), replyB = socket.sent.at(-1)!;
    a.close(); await endedA; socket.reply(null);
    socket.receive({ id: lateA.id, result: catalog });
    socket.receive({ id: replyB.id, result: catalog }); await expect(pendingB).resolves.toEqual(catalog);
    expect(app.connected).toBe(true);
    expect(socket.sent.filter(value => value.type === "page_close").map(value => value.pageId)).toEqual([a.id]);
    const wrongFormat = b.prepareMedia(selection, new AbortController().signal);
    socket.reply({ sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "hls" });
    await expect(wrongFormat).rejects.toThrow();
    const reading = b.read(); socket.reply(state); await expect(reading).resolves.toEqual(state);
  } finally { app.close(); }
});

test("App metrics retain measurable streams alongside future media and direction values", async () => {
  const { app, socket } = await setup();
  try {
    const id = crypto.randomUUID();
    const stream = { flowId: id, publicationId: id, selected: true, direction: "send", media: "video",
      outputId: id, mid: "picture", rid: null, codec: "fixture", sampleTimestampMs: 10, ageMs: 0,
      bytes: 42, packets: 1, rttMs: null, lossFraction: null, jitterMs: null };
    const connection = { pairId: id, connectionId: id, peerId: id, sampleTimestampMs: 10, ageMs: 0, rttMs: null, bweBps: null };
    const read = (streams: unknown[][]) => {
      const reading = app.connectionMetrics("room");
      socket.reply({ sessionId: id, bindingId: id, connections: streams.map(items => ({ ...connection, streams: items })) });
      return reading;
    };
    const nextMedia = { direction: "send", media: "future" }, nextDirection = { direction: "future", media: "audio" };
    const mixed = await read([[stream, nextMedia], [nextDirection]]);
    expect(mixed.connections.map(value => value.streams)).toEqual([[stream], []]);
    expect((await read([[nextDirection, nextMedia]])).connections[0]?.streams).toEqual([]);
    await expect(read([[stream, { ...stream, lossFraction: 2 }]])).rejects.toThrow();
    await expect(read([[{ direction: null, media: "future" }]])).rejects.toThrow();
    expect((await read([[]])).connections[0]?.streams).toEqual([]);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test("page media listings retain supported choices alongside future formats", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const file = { id: crypto.randomUUID(), order: 0, name: "Clip", displayURL: "https://media.test/clip.mp4", format: "file" };
    const hls = { ...file, id: crypto.randomUUID(), format: "hls" };
    const future = { format: "future" };
    const list = (choices: unknown[], byteSource: unknown = null) => {
      const reading = page.mediaSources();
      socket.reply({ choices, indexedCandidates: [], mpdCandidates: [], reader: null, byteSource });
      return reading;
    };
    expect((await list([file, future, hls])).choices).toEqual([file, hls]);
    await expect(list([file, { format: "hls" }])).rejects.toThrow();
    await expect(list([file, { format: null }])).rejects.toThrow();
    expect((await list([...Array(32).fill(future), file])).choices).toEqual([file]);
    await expect(list([file], { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "future" })).rejects.toThrow();
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test("MPD replies keep selectable tracks alongside future kinds and validate known descriptions", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), candidate = { id: crypto.randomUUID(), order: 0, name: "Manifest", hostname: "media.test" };
    const listing = page.mediaSources();
    socket.reply({ choices: [], indexedCandidates: [], mpdCandidates: [candidate], reader: null, byteSource: null });
    expect((await listing).mpdCandidates).toEqual([candidate]);
    const missing = page.mediaSources(); socket.reply({ choices: [], indexedCandidates: [], byteSource: null });
    await expect(missing).rejects.toThrow();
    const catalog = mpdCatalog(), inspecting = page.inspectMpd(candidate.id, new AbortController().signal);
    const [video, audio] = catalog.tracks;
    socket.reply({ ...catalog, url: "https://media.test/private?grant=fixture",
      tracks: [{ ...video, colorSpace: "bt709" }, { kind: "text" }, audio] });
    await expect(inspecting).resolves.toEqual(catalog);
    const malformed = page.inspectMpd(candidate.id, new AbortController().signal);
    socket.reply({ ...catalog, tracks: [video, { kind: "audio" }] });
    await expect(malformed).rejects.toThrow();
    const unknown = page.inspectMpd(candidate.id, new AbortController().signal);
    socket.reply({ ...catalog, tracks: [{ ...catalog.tracks[0], kind: "unknown" }] });
    await expect(unknown).rejects.toThrow();
    const before = socket.sent.length;
    await expect(page.prepareMedia({ sourceId: catalog.sourceId, videoId: "not-an-opaque-id" }, new AbortController().signal)).rejects.toThrow();
    expect(socket.sent).toHaveLength(before);
    const playback = page.read(); socket.reply(state); await expect(playback).resolves.toEqual(state);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test('local resource playback uses the prepared root and cancels only its opaque read', async () => {
  const {app,socket}=await setup();
  try{
    const page=await openPage(app,socket),sourceId=crypto.randomUUID(),resourceId=crypto.randomUUID();
    const pending=page.readMediaResource(sourceId,resourceId,2*1024*1024,4,new AbortController().signal);
    expect(socket.sent.at(-1)).toMatchObject({type:'page_media_resource',action:'read',pageId:page.id,sourceId,resourceId,offset:2*1024*1024,length:4});
    socket.reply({bytesBase64:btoa('data'),mimeType:'video/mp4',totalSize:3*1024*1024,eof:false});
    expect((await pending).bytes).toEqual(new TextEncoder().encode('data'));
    const text = "#EXTM3U\n" + "#".repeat(1024 * 1024);
    await expect(page.readMediaResource(sourceId, resourceId, 0, 0, new AbortController().signal)).rejects.toThrow();
    const playlist = page.readMediaResource(sourceId, resourceId, 0, null, new AbortController().signal);
    socket.reply({ bytesBase64: btoa(text), mimeType: "application/vnd.apple.mpegurl", totalSize: text.length, eof: true });
    expect(new TextDecoder().decode((await playlist).bytes)).toBe(text);
    const abort=new AbortController(),reading=page.readMediaResource(sourceId,resourceId,0,65537,abort.signal);
    const request=socket.sent.at(-1)!;const rejected=expect(reading).rejects.toMatchObject({name:'AbortError'});abort.abort();await rejected;
    expect(socket.sent.at(-1)).toMatchObject({type:'page_media_resource',action:'cancel',pageId:page.id,readId:request.readId});socket.reply(null);
    socket.receive({id:request.id,result:{bytesBase64:btoa('late'),mimeType:'video/mp4',totalSize:4,eof:true}});
    const tail = page.readMediaResource(sourceId, resourceId, 7, 65537, new AbortController().signal);
    expect(socket.sent.at(-1)).toMatchObject({ offset: 7, length: 65537 });
    socket.reply({ bytesBase64: btoa("tail"), mimeType: "video/mp4", totalSize: 11, eof: true });
    expect((await tail).bytes).toEqual(new TextEncoder().encode("tail"));
  }finally{app.close();}
});

test("source invalidation has its own listener lifetime and never becomes a playback event", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const changed = vi.fn(), playback = vi.fn(), afterClose = vi.fn();
    const unlisten = page.listenMediaSources(changed);
    page.listen(playback);
    socket.receive({ type: "page_media_changed", pageId: page.id });
    expect(changed).toHaveBeenCalledOnce();
    expect(playback).not.toHaveBeenCalled();
    unlisten();
    socket.receive({ type: "page_media_changed", pageId: page.id });
    expect(changed).toHaveBeenCalledOnce();
    page.listenMediaSources(afterClose);
    page.close();
    page.receive({ type: "page_media_changed", pageId: page.id });
    expect(afterClose).not.toHaveBeenCalled();
  } finally { app.close(); }
});
test("App playback samples require actual valid buffered ranges", () => {
  expect(nativePageStateSchema.parse({ ...state, buffered: [[0, 11], [13, 15]] }).buffered).toEqual([[0, 11], [13, 15]]);
  const { buffered: _buffered, ...obsolete } = state;
  expect(nativePageStateSchema.safeParse(obsolete).success).toBe(false);
  expect(nativePageStateSchema.safeParse({ ...state, buffered: [[15, 13]] }).success).toBe(false);
});
test.each(["caller", "unsubscribe"])("%s cancellation stops source enumeration without retiring playback", async retirement => {
  const { app, socket } = await setup();
  const page = await openPage(app, socket), candidateId = crypto.randomUUID();
  socket.receive({ type: "page_candidates", pageId: page.id, url: page.url, candidates: [{ id: candidateId, title: "Video", url: null, pageURL: page.url, duration: 60 }] });
  const selecting = page.select(candidateId, true); socket.reply(state); await selecting;
  const media = new AppPageMedia(page);
  await media.opening;
  const reading = media.read();
  await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: "page_read_element", pageId: page.id, candidateId }));
  const readRequest = socket.sent.at(-1)!;
  const lifetime = new AbortController(), publish = vi.fn();
  const observer = observeWatchSources(page, lifetime.signal, publish);
  const old = socket.sent.at(-1)!;
  let failure: unknown;
  const result = observer.ready.catch(error => { failure = error; });
  let fresh: ReturnType<typeof observeWatchSources> | undefined;
  try {
    expect(old).toMatchObject({ type: "page_media_sources", pageId: page.id });
    if (retirement === "caller") lifetime.abort(); else observer.unsubscribe();
    await vi.waitFor(() => expect(failure).toMatchObject({ name: "AbortError" }), { timeout: 200 });
    expect(app.connected).toBe(true);
    expect(socket.sent.some(command => command.type === "page_close" || command.type === "page_media_stop")).toBe(false);
    socket.receive({ id: old.id, result: { choices: [], indexedCandidates: [], mpdCandidates: [], reader: null, byteSource: null } });
    expect(publish).not.toHaveBeenCalled();
    socket.receive({ id: readRequest.id, result: state });
    await expect(reading).resolves.toEqual(state);
    const seek = media.patch({ position: 20 });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: "page_patch_candidate", pageId: page.id, patch: { position: 20 } }));
    socket.reply(null); await seek;
    fresh = observeWatchSources(page, new AbortController().signal, publish);
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_media_sources", pageId: page.id });
    socket.reply({ choices: [], indexedCandidates: [], mpdCandidates: [], reader: null, byteSource: null });
    await fresh.ready;
    expect(publish).toHaveBeenCalledOnce();
    expect(media.page).toBe(page);
    expect(app.connected).toBe(true);
  } finally {
    observer.unsubscribe(); fresh?.unsubscribe(); media.close(); app.close();
    await result; await reading.catch(() => {});
  }
});

test("App webpage selection closes pending reads on an extended window-close notification", async () => {
  const { app, socket } = await setup();
  try {
    const preparing = app.preparePage("https://video.test/page", vi.fn(), new AbortController().signal);
    const pageId = socket.sent.at(-1)!.pageId as string;
    socket.reply({ pageId });
    const page = await preparing;
    const candidateId = crypto.randomUUID();
    socket.receive({ type: "page_candidates", pageId, url: "https://video.test/page", candidates: [{ pageURL: "https://video.test/page", id: candidateId, title: "Episode", url: null, duration: null }] });
    expect(page.candidates).toHaveLength(1);
    const selecting = page.select(candidateId); socket.reply(state); await selecting;
    const reading = page.read();
    const rejected = expect(reading).rejects.toThrow("watch_page_closed");
    const events: string[] = []; page.listen(event => events.push(event));
    const capacity = app.relayCapacity();
    const result = { sessionId: crypto.randomUUID(), relayOverride: 2, seq: 0, minValidSeq: 0, retained: null };
    const confirmed = expect(capacity).resolves.toEqual(result);
    const capacityId = socket.sent.at(-1)!.id;
    socket.receive({ type: "page_closed", pageId, reason: "window_closed" });
    await rejected;
    expect(events).toEqual(["closed"]);
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_close", pageId });
    socket.reply(null);
    socket.receive({ id: capacityId, result });
    await confirmed;
    expect((app as unknown as { requests: Map<string, unknown> }).requests.size).toBe(0);
  } finally { app.close(); }
});
test.each(["page_future_event", "future_event"])("unknown App notification %s leaves page listeners and correlated reads active", async type => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const candidateId = crypto.randomUUID();
    socket.receive({ type: "page_candidates", pageId: page.id, url: page.url,
      candidates: [{ id: candidateId, pageURL: page.url, title: "Episode", url: null, duration: 60 }] });
    const selecting = page.select(candidateId); socket.reply(state); await selecting;
    const listen = vi.fn();
    page.listen(listen, candidateId);
    const reading = expect(page.read()).resolves.toEqual(state);
    const id = socket.sent.at(-1)!.id;
    socket.receive({ type, id, result: { ...state, position: 25 }, pageId: page.id, candidateId });
    for (const event of ["canplay", "closed", "blocked", "visibility-resumed"])
      socket.receive({ type: "page_sample", pageId: page.id, candidateId, event });
    socket.receive({ type: "page_sample", pageId: page.id, candidateId, event: "playing", origin: "player" });
    socket.reply(state);
    await reading;
    expect(listen.mock.calls).toEqual([["playing"]]);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});
test("page candidate descriptions can grow during another App request", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const candidate = { id: crypto.randomUUID(), pageURL: null, title: "Episode", url: null, duration: 60 };
    const capacity = app.relayCapacity();
    socket.receive({ type: "page_candidates", pageId: page.id, url: "https://video.test/page",
      title: "Upcoming episodes", candidates: [{ ...candidate, language: "en" }] });
    const result = { sessionId: crypto.randomUUID(), relayOverride: 2, seq: 0, minValidSeq: 0, retained: null };
    socket.reply(result);
    await expect(capacity).resolves.toEqual(result);
    expect(page.candidates).toEqual([candidate]);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});
test.each([undefined, -1])("invalid candidate duration (%s) retires only its page", async duration => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const reading = expect(page.read()).rejects.toThrow("watch_page_closed");
    const capacity = app.relayCapacity().catch(error => error), id = socket.sent.at(-1)!.id;
    socket.receive({ type: "page_candidates", pageId: page.id, url: page.url,
      candidates: [{ pageURL: page.url, id: crypto.randomUUID(), title: "Episode", url: null, duration }] });
    await reading;
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_close", pageId: page.id });
    const result = { sessionId: crypto.randomUUID(), relayOverride: 2, seq: 0, minValidSeq: 0, retained: null };
    socket.receive({ id, result });
    await expect(capacity).resolves.toEqual(result);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test.each(["relay schema", "relay handler", "page listener", "input schema", "input handler", "socket"])(
  "a committed screen survives unrelated failures but loses control on authority loss (%s)", async fault => {
    vi.stubGlobal("WebSocket", Socket);
    const closed = vi.fn(), fail = () => { throw new Error("fixture"); };
    const capacity = vi.fn().mockImplementationOnce(fail);
    const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION, token: "test-token", port: 8793, pagePlayer: true },
      "site", "user", "credential", "Me", { onClose: closed, onCaptureState: vi.fn(), onInputState: fail, onRelayCapacity: capacity });
    const socket = Socket.current, sessionId = crypto.randomUUID();
    socket.onopen?.(); socket.reply({ sessionId }); await app.ready;
    const publicationId = crypto.randomUUID(), captureId = crypto.randomUUID();
    try {
      const start = app.prepareCapture(publicationId, "room", { target: { kind: "display", sourceId: "1", title: "Test" },
        audio: false, showCaptureBorder: false, profile: QUALITY_PROFILES["1080p30"], codecMode: "vp8", encodingExecution: "auto" });
      socket.reply({ captureId, sessionId, codec: "vp8" }); await start;
      const commit = app.commitCapture(publicationId, captureId);
      socket.reply(null); await commit;
      expect(app.captureId(publicationId)).toBe(captureId);
      socket.receive({ type: "input_state", publicationId: crypto.randomUUID(), state: {} });
      expect(app.connected).toBe(true);
      if (fault === "socket" || fault.startsWith("input")) {
        const page = await openPage(app, socket);
        const retired = vi.fn();
        page.listen(fail);
        page.listen(retired);
        if (fault === "socket") socket.close();
        else socket.receive({ type: "input_state", publicationId, state: fault === "input schema" ? { mode: "ask" } :
          { mode: "off", platform: "windows", canSetStopShortcut: false, requests: [] } });
        expect(retired).toHaveBeenCalledWith("closed");
        expect(closed).toHaveBeenCalledOnce();
        expect(app.connected).toBe(false);
        expect(app.screens.size).toBe(0);
        return;
      }
      if (fault === "page listener") {
        const page = await openPage(app, socket);
        const next = vi.fn();
        page.listenMediaSources(fail);
        page.listenMediaSources(next);
        socket.receive({ type: "page_media_changed", pageId: page.id });
        expect(next).toHaveBeenCalledOnce();
      } else {
        const event = { type: "relay_capacity", sessionId, seq: 1, minValidSeq: 0, relayOverride: null, retained: null };
        socket.receive({ ...event, seq: fault === "relay schema" ? -1 : 1 });
        expect(capacity).toHaveBeenCalledTimes(fault === "relay schema" ? 0 : 1);
      }
      expect(closed).not.toHaveBeenCalled();
      expect(app.captureId(publicationId)).toBe(captureId);
      const stop = app.stopCapture(publicationId);
      expect(socket.sent.at(-1)).toMatchObject({ type: "stop_selected_capture", captureId });
      socket.reply(null); await stop;
      expect(app.screens.size).toBe(0);
      expect(app.connected).toBe(true);
    } finally { app.close(); }
  });

test("cancelling prepare retires the page and ignores its late confirmation", async () => {
  const { app, socket } = await setup();
  try {
    const cancel = new AbortController();
    const preparing = app.preparePage("https://video.test/page", vi.fn(), cancel.signal);
    const command = socket.sent.at(-1)!;
    const rejected = expect(preparing).rejects.toThrow("watch_page_closed");
    cancel.abort(); await rejected;
    socket.receive({ id: command.id, result: { pageId: command.pageId } });
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_close", pageId: command.pageId });
    socket.reply(null);
    expect((app as unknown as { requests: Map<string, unknown> }).requests.size).toBe(0);
  } finally { app.close(); }
});

test.each(['file', 'hls'] as const)('%s byte source registration retains the page and stop retires only its reader', async format => {
  const { app, socket } = await setup();
  try {
    const opening = app.preparePage('https://video.test/page', vi.fn(), new AbortController().signal);
    const pageId = socket.sent.at(-1)!.pageId as string; socket.reply({ pageId });
    const page = await opening;
    const choiceId = crypto.randomUUID();
    const choices = page.mediaSources();
    expect(socket.sent.at(-1)).toMatchObject({ type: 'page_media_sources', pageId });
    socket.reply({ choices: [{ id: choiceId, displayURL: 'https://media.test/movie.m3u8', order: 0, name: 'Movie', format }], indexedCandidates: [], mpdCandidates: [], reader: null, byteSource: null });
    expect((await choices).choices[0]?.format).toBe(format);
    const preparing = page.prepareMedia(choiceId, new AbortController().signal);
    expect(socket.sent.at(-1)).toMatchObject({ type: 'page_media_prepare', pageId, choiceId });
    const source = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format };
    socket.reply(source); await expect(preparing).resolves.toEqual(source);
    const stopping = page.stopMedia();
    expect(socket.sent.at(-1)).toMatchObject({ type: 'page_media_stop', pageId });
    socket.reply(null); await stopping;
    const reading = page.read(); socket.reply(state);
    await expect(reading).resolves.toEqual(state);
    expect(socket.sent.some(command => command.type === 'page_close')).toBe(false);
  } finally { app.close(); }
});

test("App 13 keeps indexed resource candidates separate from direct media choices", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const candidate = { id: crypto.randomUUID(), order: 1, name: "Observed track", hostname: "media.test", mimeType: "video/mp4", totalSize: 1000000 };
    const direct = { id: crypto.randomUUID(), displayURL: "https://media.test/movie.m3u8", order: 0, name: "Movie", format: "hls" };
    const sources = page.mediaSources();
    socket.reply({ choices: [direct], indexedCandidates: [candidate], mpdCandidates: [], reader: null, byteSource: null });
    await expect(sources).resolves.toEqual({ choices: [direct], indexedCandidates: [candidate], mpdCandidates: [], reader: null, byteSource: null });
    const missingHost = page.mediaSources();
    const { hostname: _hostname, ...oldCandidate } = candidate;
    socket.reply({ choices: [], indexedCandidates: [oldCandidate], mpdCandidates: [], reader: null, byteSource: null });
    await expect(missingHost).rejects.toThrow();
    const privateHost = page.mediaSources();
    socket.reply({ choices: [], indexedCandidates: [{ ...candidate, hostname: "media.test?private=grant" }], mpdCandidates: [], reader: null, byteSource: null });
    await expect(privateHost).rejects.toThrow();
    const obsolete = page.mediaSources();
    socket.reply({ choices: [direct], byteSource: null });
    await expect(obsolete).rejects.toThrow();
    const extended = page.mediaSources();
    const byteSource = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "hls" };
    socket.reply({ choices: [{ ...direct, label: "video" }], indexedCandidates: [{ ...candidate, url: "https://media.test/private-track" }],
      mpdCandidates: [], reader: byteSource, byteSource: { ...byteSource, label: "audio" }, discoveredAt: 1 });
    await expect(extended).resolves.toEqual({ choices: [direct], indexedCandidates: [candidate], mpdCandidates: [], reader: { resourceId: byteSource.resourceId, format: byteSource.format }, byteSource });
  } finally { app.close(); }
});

test("selected-page metadata reads use opaque IDs and enforce both byte-window bounds before sending", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), choiceId = crypto.randomUUID(), signal = new AbortController().signal;
    const offset = NATIVE_PAGE_METADATA_PREFIX_BYTES - 3;
    const reading = page.readMediaMetadata(choiceId, offset, 3, signal);
    expect(socket.sent.at(-1)).toEqual({ id: expect.any(String), type: "page_media_resource", action: "read_metadata", readId: expect.any(String), pageId: page.id, choiceId, offset, length: 3 });
    socket.reply({ mimeType: "video/mp4", totalSize: 2000000, bytesBase64: "AP8q" });
    await expect(reading).resolves.toEqual({ mimeType: "video/mp4", totalSize: 2000000, bytes: Uint8Array.of(0, 255, 42) });
    const length = NATIVE_PAGE_READ_BYTES + 1;
    const larger = page.readMediaMetadata(choiceId, 0, length, signal);
    socket.reply({ mimeType: "video/mp4", totalSize: length, bytesBase64: btoa("x".repeat(length)) });
    expect((await larger).bytes).toHaveLength(length);
    const sent = socket.sent.length;
    await expect(page.readMediaMetadata(choiceId, NATIVE_PAGE_METADATA_PREFIX_BYTES - 1, 2, signal)).rejects.toThrow();
    expect(socket.sent).toHaveLength(sent);
  } finally { app.close(); }
});

test("metadata response validation catches oversized decoded bytes and malformed or truncated replies", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), choiceId = crypto.randomUUID(), signal = new AbortController().signal;
    // 65536 and 65537 bytes have the same padded Base64 string length: decoded size needs checking.
    const oversized = page.readMediaMetadata(choiceId, 0, NATIVE_PAGE_READ_BYTES, signal);
    socket.reply({ mimeType: "video/mp4", totalSize: 1000000, bytesBase64: btoa("x".repeat(NATIVE_PAGE_READ_BYTES + 1)) });
    await expect(oversized).rejects.toThrow("invalid_app_response");
    const malformed = page.readMediaMetadata(choiceId, 0, 3, signal);
    socket.reply({ mimeType: "video/mp4", totalSize: 1000000, bytesBase64: "A===" });
    await expect(malformed).rejects.toThrow();
    const truncated = page.readMediaMetadata(choiceId, 0, 3, signal);
    socket.reply({ mimeType: "video/mp4", totalSize: 1000000, bytesBase64: "AA==" });
    await expect(truncated).rejects.toThrow("invalid_app_response");
    const playback = page.read(); socket.reply(state);
    await expect(playback).resolves.toEqual(state);
  } finally { app.close(); }
});

test.each(["caller", "page"] as const)("%s retirement cancels metadata reads and discards their late replies", async owner => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), cancel = new AbortController();
    const reading = page.readMediaMetadata(crypto.randomUUID(), 0, 3, cancel.signal);
    const command = socket.sent.at(-1)!;
    const rejected = owner === "caller" ? expect(reading).rejects.toMatchObject({ name: "AbortError" })
      : expect(reading).rejects.toThrow("watch_page_closed");
    if (owner === "caller") cancel.abort(); else page.close();
    await rejected;
    socket.receive({ id: command.id, result: { mimeType: "video/mp4", totalSize: 1000000, bytesBase64: "AP8q" } });
    if (owner === "caller") {
      expect(socket.sent.at(-1)).toMatchObject({ type: "page_media_resource", action: "cancel", pageId: page.id, readId: command.readId });
      socket.reply(null);
      expect(socket.sent.some(value => value.type === "page_close")).toBe(false);
      const playback = page.read(); socket.reply(state);
      await expect(playback).resolves.toEqual(state);
    } else socket.reply(null);
    expect((app as unknown as { requests: Map<string, unknown> }).requests.size).toBe(0);
  } finally { app.close(); }
});

test("indexed preparation keeps the page owner and returns only an HLS byte source", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), signal = new AbortController().signal;
    const video = { choiceId: crypto.randomUUID(), totalSize: 1000, codec: "av01.0.08M.08", timescale: 16000,
      mediaOffset: 100, initBase64: "AAAA", segments: [[900, 80000] as [number, number]] };
    const preparing = page.prepareMedia({ video }, signal);
    expect(socket.sent.at(-1)).toEqual({ id: expect.any(String), type: "page_media_prepare_indexed", pageId: page.id, video });
    const source = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "hls" };
    socket.reply(source); await expect(preparing).resolves.toEqual(source);
    const invalid = page.prepareMedia({ video }, signal);
    socket.reply({ ...source, format: "file" }); await expect(invalid).rejects.toThrow();
    const playback = page.read(); socket.reply(state); await expect(playback).resolves.toEqual(state);
  } finally { app.close(); }
});

test("indexed preparation measures the whole App request before sending and discards late cancelled replies", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), signal = new AbortController().signal;
    const video = { choiceId: crypto.randomUUID(), totalSize: 1000, codec: "av01.0.08M.08", timescale: 16000,
      mediaOffset: 100, initBase64: btoa("x".repeat(100000)), segments: [[900, 80000] as [number, number]] };
    const audio = { ...video, choiceId: crypto.randomUUID(), codec: "mp4a.40.2" }, sent = socket.sent.length;
    await expect(page.prepareMedia({ video, audio }, signal)).rejects.toThrow("watch_resource_limit");
    expect(socket.sent).toHaveLength(sent);
    const cancel = new AbortController();
    const preparing = page.prepareMedia({ video: { ...video, initBase64: "AAAA" } }, cancel.signal);
    const command = socket.sent.at(-1)!, rejected = expect(preparing).rejects.toMatchObject({ name: "AbortError" });
    cancel.abort(); await rejected;
    socket.receive({ id: command.id, result: { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "hls" } });
    // Native cleanup remains the explicit page operation owned by the cancelling selection.
    const stopped = page.stopMedia(); socket.reply(null); await stopped;
    const playback = page.read(); socket.reply(state); await expect(playback).resolves.toEqual(state);
    expect(socket.sent.some(value => value.type === "page_close")).toBe(false);
  } finally { app.close(); }
});


test("hiding and refocusing a source page preserves its requests and lifetime", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const hide = page.hide();
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_hide", pageId: page.id });
    socket.reply(null); await hide;
    expect(socket.sent.some(command => command.type === "page_close")).toBe(false);
    const reading = page.read(); socket.reply(state); expect(await reading).toEqual(state);
    const focus = page.focus();
    expect(socket.sent.at(-1)).toMatchObject({ type: "page_focus", pageId: page.id });
    socket.reply(null); await focus;
    page.close(); expect(socket.sent.at(-1)).toMatchObject({ type: "page_close", pageId: page.id });
  } finally { app.close(); }
});


test("opening a Native room confirms the reserved room summary", async () => {
  const { app, socket } = await setup();
  const settings = { id: "room", icon: "couch", name: "Room", access: "private", hidden: false } as const;
  const room = { ...settings, creatorId: "user", hasPassword: false, voiceBitrate: 64000, relayCapacity: 1 };
  try {
    const opened = { type: "opened", room };
    for (const result of [room, { type: "opened", room: { id: room.id } },
      { type: "opened", room: { ...room, id: "other" } }, opened]) {
      const opening = app.open(settings);
      await Promise.resolve();
      socket.reply(result);
      if (result === opened) await expect(opening).resolves.toEqual(room);
      else await expect(opening).rejects.toThrow("invalid_app_response");
    }
  } finally { app.close(); }
});

test("populated future room-open outcome settles only its waiting owner", async () => {
  const { app, socket } = await setup();
  const settings = { id: "room", icon: "couch", name: "Room", access: "private", hidden: false } as const;
  const room = { ...settings, creatorId: "user", hasPassword: true, voiceBitrate: 64000, relayCapacity: 1 };
  try {
    const first = app.open(settings);
    await Promise.resolve();
    const openId = socket.sent.at(-1)!.id;
    const capacity = app.relayCapacity();
    const otherId = socket.sent.at(-1)!.id;
    socket.receive({ id: openId, result: { type: "future_room_outcome", room, reason: "future_condition" } });
    await expect(first).rejects.toThrow("invalid_app_response");
    const other = { sessionId: crypto.randomUUID(), relayOverride: 3, seq: 0, minValidSeq: 0, retained: null };
    socket.receive({ id: otherId, result: other });
    await expect(capacity).resolves.toEqual(other);
    const retry = app.open(settings);
    await Promise.resolve();
    socket.receive({ id: socket.sent.at(-1)!.id, revisionHint: 4, result: { type: "opened", details: {}, room: { ...room, futureProperty: 3 } } });
    await expect(retry).resolves.toEqual(room);
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test.each(["app-update", "domain_update_required"])("Native hello rejection %s retires App control and preserves upgrade guidance", async error => {
  vi.stubGlobal("WebSocket", Socket);
  const closed = vi.fn();
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793 }, "site", "user", "credential", "Me", { onClose: closed, onCaptureState: () => {} });
  Socket.current.onopen?.();
  Socket.current.receive({ id: Socket.current.sent[0].id, error });
  await expect(app.waitReady().catch(channelAppDiscovery.compatibilityIssue)).resolves.toBe(error);
  expect(closed).toHaveBeenCalledOnce();
  expect(app.connected).toBe(false);
  expect(Socket.current.readyState).toBe(3);
});

test.each([
  ["hosting_unavailable", { message: "app_channel_unreachable", cause: { message: "hosting_unavailable" } }],
  ["owner_mismatch", { message: "owner_mismatch" }],
] as const)("an App answering hello with %s is told apart from an App that was not found", async (error, expected) => {
  vi.stubGlobal("WebSocket", Socket);
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793 }, "site", "user", "credential", "Me", { onClose: () => {}, onCaptureState: () => {} });
  Socket.current.onopen?.();
  Socket.current.receive({ id: Socket.current.sent[0].id, error });
  await expect(app.waitReady()).rejects.toMatchObject(expected);
  expect(app.connected).toBe(false);
});

test("a restore without space on this device names this device", async () => {
  const { app } = await setup();
  try {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "restore_scratch_limit" }, { status: 507 })));
    await expect(app.restoreRoom(new Blob())).rejects.toThrow("app_storage_full");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "backup_room_mismatch" }, { status: 400 })));
    await expect(app.restoreRoom(new Blob())).rejects.toThrow("backup_room_mismatch");
  } finally { app.close(); }
});

test.each([
  { name: "no outcome", reply: {} },
  { name: "both outcomes", reply: { result: null, error: "app_failed" } },
  { name: "non-null acknowledgement", reply: { result: { type: "deferred" } } },
  { name: "empty error", reply: { error: "" } },
  { name: "non-string error", reply: { error: 42 } },
])("a correlated App reply with $name rejects only its request", async ({ reply }) => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const focus = page.focus();
    const id = socket.sent.at(-1)!.id;
    const reading = page.read();
    socket.receive({ id, ...reply });
    socket.reply(state);
    await Promise.all([
      expect(focus).rejects.toThrow("invalid_app_response"),
      expect(reading).resolves.toEqual(state),
    ]);

    expect(app.connected).toBe(true);
    const retry = page.focus();
    socket.reply(null);
    await expect(retry).resolves.toBeUndefined();
  } finally { app.close(); }
});

test.each([0, null])("an invalid App message type %s cannot confirm a valid read result", async type => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const reading = expect(page.read()).rejects.toThrow("watch_page_closed");
    socket.receive({ type, id: socket.sent.at(-1)!.id, result: state });
    await reading;
    expect(app.connected).toBe(false);
    expect(socket.readyState).toBe(3);
  } finally { app.close(); }
});

test.each([
  { name: "no outcome", reply: {} },
  { name: "an invalid diagnostic instance", reply: { result: { sessionId: crypto.randomUUID(), diagnosticInstance: "invalid" } } },
  { name: "a result without a Native endpoint", reply: { result: {} } },
])("hello with $name leaves App control disconnected", async ({ reply }) => {
  vi.stubGlobal("WebSocket", Socket);
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793 }, "site", "user", "credential", "Me", { onClose: () => {}, onCaptureState: () => {} });
  Socket.current.onopen?.();
  Socket.current.receive({ id: Socket.current.sent[0].id, ...reply });
  await expect(app.ready).rejects.toThrow("invalid_app_response");
  expect(app.connected).toBe(false);
  expect(Socket.current.readyState).toBe(3);
});

test("socket close and its pending hello rejection retire the App link once", async () => {
  vi.stubGlobal("WebSocket", Socket);
  const closed = vi.fn();
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793 }, "site", "user", "credential", "Me", { onClose: closed, onCaptureState: () => {} });
  const failed = expect(app.ready).rejects.toThrow("app_disconnected");
  Socket.current.onopen?.();
  Socket.current.close();
  await failed;
  expect(closed).toHaveBeenCalledOnce();
});

test("cancelling the only pending readiness caller retires admission but preserves ready control", async () => {
  vi.stubGlobal("WebSocket", Socket);
  const closed = vi.fn();
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793 }, "site", "user", "credential", "Me", { onClose: closed, onCaptureState: () => {} });
  const attempt = new AbortController();
  const cancelled = expect(app.waitReady(attempt.signal)).rejects.toMatchObject({ name: "AbortError" });
  Socket.current.onopen?.();
  attempt.abort();
  await cancelled;
  expect(Socket.current.readyState).toBe(3);
  expect(closed).toHaveBeenCalledOnce();

  const { app: ready } = await setup();
  const readyAttempt = new AbortController();
  try {
    await ready.waitReady(readyAttempt.signal);
    readyAttempt.abort();
    expect(ready.connected).toBe(true);
  } finally { ready.close(); }
});

test('original-page selection retirement keeps the App and a newer pending candidate alive', async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), first = crypto.randomUUID(), next = crypto.randomUUID();
    socket.receive({ type: 'page_candidates', pageId: page.id, url: page.url, candidates: [first, next].map(id => ({ pageURL: page.url, id, title: 'Video', url: null, duration: 60 })) });
    const selecting = page.select(first, true); socket.reply(state); await selecting;
    const current = new AppPageMedia(page), candidate = new AppPageMedia(page, next, page.hold());
    await Promise.all([current.opening, candidate.opening]);
    const currentEvents = vi.fn(), nextEvents = vi.fn(); current.listen(currentEvents); candidate.listen(nextEvents);
    socket.receive({ type: 'page_selection_lost', pageId: page.id, candidateId: first });
    expect(page.selectedCandidateId).toBeUndefined();
    expect(currentEvents).toHaveBeenCalledExactlyOnceWith('source-unavailable');
    expect(nextEvents).not.toHaveBeenCalled();
    expect(app.connected).toBe(true);
    expect(socket.sent.some(command => command.type === 'page_close')).toBe(false);
    const switching = page.select(next, true); socket.reply(state); await switching;
    socket.receive({ type: 'page_selection_lost', pageId: page.id, candidateId: first });
    expect(page.selectedCandidateId).toBe(next);
    expect(nextEvents).not.toHaveBeenCalled();
    candidate.close(); current.close();
  } finally { app.close(); }
});

test("a late original-page playback command keeps its candidate across another selection", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), a = crypto.randomUUID(), b = crypto.randomUUID();
    socket.receive({ type: "page_candidates", pageId: page.id, url: page.url, candidates: [a, b].map(id => ({ pageURL: page.url, id, title: "Video", url: null, duration: 60 })) });
    const first = page.select(a, true); socket.reply(state); await first;
    const incumbent = new AppPageMedia(page);
    await incumbent.opening;
    const next = new AppPageMedia(page, b, page.hold());
    await next.opening;
    const read = next.read();
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: "page_read_element", pageId: page.id, candidateId: b }));
    expect(page.selectedCandidateId).toBe(a);
    socket.reply(state); await read;
    const replacement = page.select(b, true); socket.reply(state); await replacement;
    const patch = { paused: false, position: 18, rate: 1.25 };
    const applying = incumbent.patch(patch);
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: "page_patch_candidate", pageId: page.id, candidateId: a, originalPage: true, patch }));
    socket.reply(null); await applying;
    next.close(); incumbent.close();
  } finally { app.close(); }
});

test('selection loss before a queued selection reply cannot restore the retired candidate', async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket), candidateId = crypto.randomUUID();
    socket.receive({ type: 'page_candidates', pageId: page.id, url: page.url, candidates: [{ pageURL: page.url, id: candidateId, title: 'Video', url: null, duration: 60 }] });
    const selecting = page.select(candidateId, true);
    const rejected = expect(selecting).rejects.toThrow('watch_source_unavailable');
    const reply = socket.sent.at(-1)!;
    socket.receive({ type: 'page_selection_lost', pageId: page.id, candidateId });
    socket.receive({ id: reply.id, result: state });
    await rejected;
    expect(page.selectedCandidateId).toBeUndefined();
    expect(app.connected).toBe(true);
    expect(socket.sent.some(command => command.type === 'page_close')).toBe(false);
  } finally { app.close(); }
});

test.each(['ready', 'loading', 'removed'] as const)('prepared page candidate owns only its own media events (%s)', async phase => {
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  const states = { a: { ...state, duration: 60, readyState: 4 }, b: { ...state, duration: 60, readyState: phase === 'ready' ? 4 : 1 } };
  const page = new AppPage(crypto.randomUUID(), 'https://video.test/a', async command => command.candidateId === b ? states.b : states.a, vi.fn(), vi.fn());
  const candidates = [{ id: a, pageURL: page.url, title: 'A', url: null, duration: 60 },
    { id: b, pageURL: 'https://video.test/b', title: 'B', url: null, duration: 60 }];
  page.receive({ type: 'page_candidates', pageId: page.id, url: page.url, candidates });
  await page.select(a, true);
  const incumbent = new AppPageMedia(page), incumbentEvents = vi.fn();
  incumbent.listen(incumbentEvents);
  const media = new AppPageMedia(page, b, page.hold());
  const player = new WatchPlayer('room', true, media, vi.fn()), published = vi.fn(async (_value: unknown) => {});
  try {
    await Promise.all([incumbent.opening, media.opening]);
    page.receive({ type: 'page_sample', pageId: page.id, candidateId: a, event: 'waiting' });
    page.receive({ type: 'page_blocked', pageId: page.id, candidateId: a });
    expect(incumbentEvents.mock.calls.map(([event]) => event)).toEqual(['waiting', 'blocked']);
    expect(player.blocked).toBe(false);
    let settled = false;
    const ready = player.ready().then(() => { settled = true; });
    if (phase === 'removed') {
      const rejected = expect(ready).rejects.toThrow('watch_source_unavailable');
      page.receive({ type: 'page_candidates', pageId: page.id, url: page.url, candidates: [candidates[0]] });
      await rejected;
      expect(page.selectedCandidateId).toBe(a);
      expect(incumbentEvents).toHaveBeenCalledTimes(2);
      return;
    }
    if (phase === 'loading') {
      await Promise.resolve(); await Promise.resolve();
      expect(settled).toBe(false);
      states.b.readyState = 4;
      page.receive({ type: 'page_sample', pageId: page.id, candidateId: b, event: 'loadeddata' });
    }
    await ready;
    player.calibrate(performance.now(), performance.now());
    await page.select(b, true);
    player.activate(published);
    await player.publish();
    expect(published.mock.lastCall?.[0]).toMatchObject({ paused: false, position: state.position });
    const receivedA = incumbentEvents.mock.calls.length;
    page.receive({ type: 'page_sample', pageId: page.id, candidateId: b, event: 'waiting' });
    await player.serialize(async () => {});
    expect(published.mock.lastCall?.[0]).toMatchObject({ paused: true });
    expect(incumbentEvents).toHaveBeenCalledTimes(receivedA);
  } finally { player.close(); incumbent.close(); page.close(); }
});

test("App 27 receives a surviving popup and its retirement while the opener has no navigable URL", async () => {
  const { app, socket } = await setup();
  try {
    const page = await openPage(app, socket);
    const address = page.url, id = crypto.randomUUID();
    const popup = { id, pageURL: "https://popup.test/episode", title: "Episode", url: null, duration: null };
    const opaque = { ...popup, id: crypto.randomUUID(), pageURL: null };
    const send = (candidates: object[]) => socket.receive({ type: "page_candidates", pageId: page.id, url: address, candidates });
    send([popup, opaque]);
    expect(page.candidatePageURL(id)).toBe(popup.pageURL);
    expect(page.candidatePageURL(opaque.id)).toBeNull();
    send([]);
    expect(page.candidates).toEqual([]);
    expect(() => page.candidatePageURL(id)).toThrow("watch_page_unavailable");
    expect(app.connected).toBe(true);
  } finally { app.close(); }
});

test("replaces preparation facts and ignores messages from a retired App socket", async () => {
  const first = await setup();
  const snapshot = { type: "native_preparation", attempts: [{
    roomId: "room", bindingId: crypto.randomUUID(), publicationId: crypto.randomUUID(),
    pairId: crypto.randomUUID(), flowId: crypto.randomUUID(), connectionId: crypto.randomUUID(), peerId: crypto.randomUUID(), direction: "receive", state: "selected",
  }] };
  first.socket.receive(snapshot);
  expect(first.app.nativePreparation).toEqual(snapshot.attempts);
  const endpoint = first.app.localEndpoint();
  const request = first.socket.sent.at(-1)!;
  expect(request.type).toBe("local_endpoint");
  const selected = snapshot.attempts[0];
  const running = { ...selected, connectionId: crypto.randomUUID(), state: "running" };
  first.socket.receive({ ...snapshot, attempts: [
    { ...selected, state: "future" }, { ...selected, bindingId: undefined }, { ...selected, flowId: undefined }, running,
  ] });
  expect(first.app.connected).toBe(true);
  expect(first.app.nativePreparation).toEqual([running]);
  first.socket.receive({ ...snapshot, id: request.id, attempts: [{ ...selected, flowId: "invalid" }] });
  expect(first.app.connected).toBe(true);
  expect(first.app.nativePreparation).toEqual([]);
  const sessionId = crypto.randomUUID();
  first.socket.receive({ id: request.id, result: { sessionId } });
  await expect(endpoint).resolves.toBe(sessionId);
  first.app.close();
  const next = await setup();
  try {
    first.socket.receive(snapshot);
    expect(first.app.nativePreparation).toEqual([]);
    expect(next.app.nativePreparation).toEqual([]);
    next.socket.receive(snapshot);
    expect(next.app.nativePreparation).toEqual(snapshot.attempts);
  } finally { next.app.close(); }
});
