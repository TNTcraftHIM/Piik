import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelApp } from "../src/client/channel/app-link";
import { DEFAULT_QUALITY_SETTINGS } from "../src/shared/protocol";
import { act, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mountReactDOM } from "./fixtures/react-dom";
import { ObsConnection, ObsWaiting } from "../src/client/channel/components/ChannelExternalInput";
import { ShareTools, StartShare } from "../src/client/channel/components/ChannelShareControl";
import type { ChannelController } from "../src/client/channel/types";
import { channelErrorPresentation } from "../src/client/ui/error-presentation";
import { setCopy, t } from "../src/client/ui/copy";

vi.mock("../src/client/channel/components/ChannelSettingsDialog", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/client/channel/components/ChannelSettingsDialog")>();
  return { ...actual, ChannelSettingsDialog: ({ children }: { children: ReactNode }) => createElement("div", null, children) };
});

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

afterEach(() => { vi.unstubAllGlobals(); setCopy({ lang: "en" }); });

test("OBS setup passes from the picker to the waiting tile and returns to settings while a picture is shared", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  const close = vi.fn();
  vi.mocked(document.createElement).mockImplementation(tag => Object.assign(create(tag), { scrollTo() {}, hidePopover: close }));
  const channel = { pending: new Set(), remoteControls: new Map(), quality: DEFAULT_QUALITY_SETTINGS, captureOptions: {}, externalScreenInputAvailable: true,
    browserCapturePreparation: vi.fn(), nativeCaptureRequest: vi.fn(), nativeCaptureSelection: vi.fn(),
    sourceSelectionCommitting: vi.fn(), externalInput: () => input,
    prepareExternalScreen: vi.fn(async () => { input = { publicationId: "p", state: "waiting", endpoint: "https://inert.example/whip", token: "test", replacing: false, started: false }; }),
    startExternalScreen: vi.fn(async () => {}), releaseExternalScreen: vi.fn(async () => {}),
  } as unknown as ChannelController;
  let input: object | undefined;
  // As the page does, the start runs its operation at once.
  const run = vi.fn((_target: unknown, operation: () => Promise<void>, _source: string, _title?: string) => { void operation(); });
  const button = (name: string, within: Element = container) => Array.from(within.getElementsByTagName("button"))
    .find(node => node.getAttribute("aria-label") === name)!;
  const click = (node: Element) => act(async () => dispatch("click", node));
  const props = { channel, roomId: "room", disabled: false, onWatch() {}, action: { run, clearError() {} } };
  const render = (target?: { kind: "screen"; id: string }) => act(async () => root.render(target
    ? createElement(ShareTools, { ...props, target, title: "OBS" }) : createElement(StartShare, props)));
  const toggle = (panel: Element, name: string, newState: string) => act(async () => {
    const listener = vi.mocked(panel.addEventListener).mock.calls.find(([event]) => event === name)![1];
    (listener as (event: object) => void)({ type: name, target: panel, newState });
  });
  try {
    await render();
    const panel = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("class")?.includes("c3-share-picker"))!;
    await click(button(t("en", "host.start")));
    await toggle(panel, "toggle", "open");
    await click(button("OBS"));
    const prepare = vi.mocked(channel.prepareExternalScreen);
    expect(prepare).toHaveBeenCalledOnce();
    const [, target] = prepare.mock.calls[0]!;
    expect(target).toMatchObject({ kind: "add" });
    // Start waits for the values OBS asks for, then takes them as every source's start does.
    expect(button(t("en", "host.start"), panel).hasAttribute("disabled")).toBe(true);
    await render();
    expect(button(t("en", "host.start"), panel).hasAttribute("disabled")).toBe(false);
    // Where OBS stands closes its steps; before the share starts, its picture is only received.
    expect(panel.textContent).toContain(t("en", "screen.obsWaitingToStart"));
    input = { ...input, state: "prepared" };
    await render();
    expect(panel.textContent).toContain(t("en", "screen.obsReceiving"));
    expect(panel.textContent).not.toContain(t("en", "screen.obsLive"));
    const closed = close.mock.calls.length;
    await click(button(t("en", "host.start"), panel));
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]!.slice(2)).toEqual(["obs", "OBS"]);
    expect(channel.startExternalScreen).toHaveBeenCalledWith("room", target);
    // The share starts before the picker closes.
    expect(close.mock.calls.length).toBeGreaterThan(closed);
    expect(vi.mocked(channel.startExternalScreen).mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder.at(-1)!);
    await toggle(panel, "beforetoggle", "closed");
    expect(channel.releaseExternalScreen).toHaveBeenCalledWith("room", target);
    expect(vi.mocked(channel.releaseExternalScreen).mock.invocationCallOrder[0])
      .toBeGreaterThan(vi.mocked(channel.startExternalScreen).mock.invocationCallOrder[0]!);
    await toggle(panel, "toggle", "closed");

    // The picker is gone. Its instructions are available in settings before the first picture.
    const screen = { kind: "screen" as const, id: "p" };
    input = { ...input, started: true, state: "waiting" };
    await render(screen);
    const settings = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("class")?.includes("c3-quality-picker"))!;
    await toggle(settings, "toggle", "open");
    expect(settings.textContent).toContain(t("en", "screen.obsWaitingToStart"));
    expect(settings.textContent).toContain(t("en", "screen.obsStepFields"));
    // The App can go live before the room lists the share.
    input = { ...input, state: "live" };
    await render(screen);
    expect(settings.textContent).toContain("Opus");
    expect(settings.textContent).not.toContain("Bearer Token");
    expect(settings.textContent).not.toContain(t("en", "screen.obsLive"));
    Object.assign(channel, {
      state: { publications: [{ ...screen, roomId: "room", source: { name: "OBS" } }], channel: { rooms: [] }, voice: [] },
      ownedScreens: new Set(["p"]), streams: new Map(), screenCodec: vi.fn(), screenEncodingExecution: vi.fn(),
      screenQuality: vi.fn(), sourceAudio: vi.fn(), sourceMicrophone: vi.fn(),
    });
    await render(screen);
    expect(settings.textContent).toContain("Bearer Token");
    expect(settings.textContent).toContain(t("en", "screen.obsLive"));
    // Once the room lists the share, its settings hold the steps and where OBS stands; the tile keeps only the values.
    input = { ...input, state: "waiting" };
    await render(screen);
    expect(settings.textContent).toContain("Bearer Token");
    expect(settings.textContent).toContain(t("en", "screen.obsWaitingToStart"));
    input = { ...input, state: "error" };
    await render(screen);
    expect(settings.textContent).toContain("Opus");
    expect(settings.textContent).toContain("Bearer Token");
    expect(settings.textContent).toContain(t("en", "channel.error.externalInputFailed"));
    input = { ...input, replacing: true };
    await render(screen);
    expect(settings.textContent).toContain("Bearer Token");
    expect(settings.textContent).toContain(t("en", "channel.error.externalInputFailed"));
    expect(button(t("en", "screen.obsCancel"), settings)).toBeDefined();
  } finally { await act(async () => root.unmount()); }
});

test("Your OBS share's tile renders one prioritized setup/values composition, and its thumbnail keeps only status", () => {
  setCopy({ lang: "en" });
  const input = { endpoint: "https://inert.example/whip", token: "test", state: "waiting" as const };
  const html = renderToStaticMarkup(createElement(ObsWaiting, { input, thumbnail: false }));
  expect(html).toContain(t("en", "screen.obsStepService"));
  expect(html).toContain("Bearer Token");
  expect(html.match(/<input\b/g)).toHaveLength(2);
  // Only this computer reaches the address, so both values are shown.
  expect(html).not.toContain('type="password"');
  expect(html).toContain(t("en", "screen.obsWaitingToStart"));
  const failed = renderToStaticMarkup(createElement(ObsWaiting, { input: { ...input, state: "error" as const }, thumbnail: false }));
  expect(failed).toContain("data-has-error");
  expect(failed).toContain(t("en", "channel.error.externalInputFailed"));
  const thumbnail = renderToStaticMarkup(createElement(ObsWaiting, { input, thumbnail: true }));
  expect(thumbnail).toContain(t("en", "screen.obsWaitingToStart"));
  expect(thumbnail).not.toContain("Bearer Token");
});

async function setup() {
  vi.stubGlobal("WebSocket", Socket);
  const app = new ChannelApp({ service: "piik-app", ...PRODUCT_VERSION,
    token: "test-token", port: 8793 }, "site", "user", "credential", "Me", { onClose: () => {}, onCaptureState: () => {} });
  const socket = Socket.current;
  socket.onopen?.(); socket.reply({ sessionId: crypto.randomUUID() }); await app.ready;
  return { app, socket };
}
async function arm(app: ChannelApp, socket: Socket, publication: string) {
  const preparing = app.prepareExternalInput(publication, "room");
  socket.reply({ endpoint: "http://127.0.0.1:8793/whip/test", token: "test-input" });
  await preparing;
}
function prepared(socket: Socket, publicationId: string) {
  const captureId = crypto.randomUUID();
  socket.receive({ type: "external_input_state", publicationId, state: "prepared", captureId,
    sessionId: crypto.randomUUID(), codec: "h264" });
  return captureId;
}

test.each(["waiting", "closed"] as const)("OBS %s retires its preparation without inventing capture audio controls", async state => {
  const { app, socket } = await setup();
  try {
    const publicationId = crypto.randomUUID();
    const arming = app.prepareExternalInput(publicationId, "room");
    const audioWhileArming = app.hasSourceAudioControl(publicationId);
    socket.reply({ endpoint: "http://127.0.0.1:8793/whip/test", token: "test-input" });
    await arming;
    expect(audioWhileArming).toBe(false);
    prepared(socket, publicationId);
    expect(app.hasSourceAudioControl(publicationId)).toBe(false);
    socket.receive({ type: "external_input_state", publicationId, state });
    expect(app.hasCapture(publicationId)).toBe(false);
    expect(app.hasSourceAudioControl(publicationId)).toBe(false);
    const commands = socket.sent.length;
    await app.cancelCapture(publicationId);
    expect(socket.sent).toHaveLength(commands);
    expect(app.externalInput(publicationId)?.state).toBe(state === "waiting" ? "waiting" : undefined);
  } finally { app.close(); }
});

test("an unreadable OBS permit is cancelled while unrelated App requests finish", async () => {
  const { app, socket } = await setup();
  try {
    const publicationId = crypto.randomUUID();
    const reading = app.relayCapacity();
    const capacityRequest = socket.sent.at(-1)!;
    const arming = expect(app.prepareExternalInput(publicationId, "room")).rejects.toThrow();
    socket.reply({ type: "future_descriptor" });
    const capacity = { sessionId: crypto.randomUUID(), relayOverride: null, seq: 0, minValidSeq: 0, retained: null };
    socket.receive({ id: capacityRequest.id, result: capacity });
    await expect(reading).resolves.toEqual(capacity);
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: "cancel_external_input", publicationId }));
    socket.reply(null);
    await arming;
    expect(app.externalInput(publicationId)).toBeUndefined();
    expect(app.hasCapture(publicationId)).toBe(false);
  } finally { app.close(); }
});

test("a late OBS descriptor cannot cancel the next preparation for the same publication", async () => {
  const { app, socket } = await setup();
  try {
    const publicationId = crypto.randomUUID();
    const first = expect(app.prepareExternalInput(publicationId, "room")).rejects.toMatchObject({ name: "AbortError" });
    const oldRequest = socket.sent.at(-1)!;
    const cancelling = app.cancelCapture(publicationId);
    socket.reply(null); await cancelling;
    const next = app.prepareExternalInput(publicationId, "room");
    socket.receive({ id: oldRequest.id, result: { type: "future_descriptor" } });
    await first;
    expect(socket.sent.at(-1)?.type).toBe("prepare_external_input");
    socket.reply({ endpoint: "http://127.0.0.1:8793/whip/test", token: "test-input" });
    await next;
    expect(app.externalInput(publicationId)?.state).toBe("waiting");
  } finally { app.close(); }
});

test("an unknown commit outcome leaves the capture unconfirmed", async () => {
  const { app, socket } = await setup();
  try {
    const publicationId = crypto.randomUUID();
    await arm(app, socket, publicationId);
    const captureId = prepared(socket, publicationId);
    const commit = app.commitCapture(publicationId, captureId);
    socket.reply({ type: "deferred" });
    await expect(commit).rejects.toThrow("invalid_app_response");
    expect(app.hasCapture(publicationId)).toBe(false);
    const cancel = app.cancelCapture(publicationId);
    expect(socket.sent.at(-1)?.type).toBe("cancel_external_input");
    socket.reply(null);
    await cancel;
  } finally { app.close(); }
});

test("retiring OBS permission preserves a replacement Native capture preparation", async () => {
  const { app, socket } = await setup();
  try {
    const publicationId = crypto.randomUUID();
    await arm(app, socket, publicationId);
    const preparing = app.prepareCapture(publicationId, "room", { target: { kind: "display", sourceId: "1", title: "Display" },
      audio: false, showCaptureBorder: false, profile: DEFAULT_QUALITY_SETTINGS, codecMode: "h264", encodingExecution: "auto" });
    const captureId = crypto.randomUUID();
    socket.reply({ captureId, sessionId: crypto.randomUUID(), codec: "h264" });
    await preparing;
    expect(app.hasSourceAudioControl(publicationId)).toBe(true);
    const committing = app.commitCapture(publicationId, captureId);
    socket.receive({ type: "external_input_state", publicationId, state: "closed" });
    socket.reply(null); await committing;
    expect(app.hasCapture(publicationId)).toBe(true);
    expect(app.hasSourceAudioControl(publicationId)).toBe(true);
  } finally { app.close(); }
});

test.each(["zh", "en"] as const)("OBS actual format reaches one %s alert and clears on corrected input", async lang => {
  const { app, socket } = await setup();
  try {
    const independent = crypto.randomUUID();
    const preparing = app.prepareCapture(independent, "other", { target: { kind: "display", sourceId: "1", title: "Display" },
      audio: false, showCaptureBorder: false, profile: DEFAULT_QUALITY_SETTINGS, codecMode: "h264", encodingExecution: "auto" });
    const captureId = crypto.randomUUID();
    socket.reply({ captureId, sessionId: crypto.randomUUID(), codec: "h264" }); await preparing;
    const committing = app.commitCapture(independent, captureId); socket.reply(null); await committing;
    const publicationId = crypto.randomUUID();
    await arm(app, socket, publicationId);
    const permit = app.externalInput(publicationId)!;
    const unsupportedVideoFormat = { codec: "h264", profileIdc: 110, constraintFlags: 0, levelIdc: 52 };
    setCopy({ lang });
    const capacity = app.relayCapacity();
    for (const format of [unsupportedVideoFormat, { ...unsupportedVideoFormat, bitDepth: 10 }, unsupportedVideoFormat]) {
      socket.receive({ type: "external_input_state", publicationId, state: "error", error: "external_video_format_unsupported", unsupportedVideoFormat: format });
      const input = app.externalInput(publicationId)!;
      expect(input).toMatchObject({ endpoint: permit.endpoint, token: permit.token });
      expect(input.unsupportedVideoFormat).toEqual(unsupportedVideoFormat);
      const html = renderToStaticMarkup(createElement(ObsConnection, { input, busy: false, onCancel() {} }));
      expect(html).toContain("High 10"); expect(html).toContain("6e0034"); expect(html).toContain("5.2");
      expect(html).toContain("NV12");
      expect(html).toContain(`href="https://piik.tv/docs/${lang === "zh" ? "zh/" : ""}sharing.html#share-video-and-audio-from-obs"`);
      expect(html.match(/role="alert"/g)).toHaveLength(1);
      expect(html).not.toContain("external_video_format_unsupported");
      expect(app.connected).toBe(true); expect(app.hasCapture(independent)).toBe(true);
    }
    socket.receive({ type: "external_input_state", publicationId, state: "error", error: "external_video_format_unsupported",
      unsupportedVideoFormat: { codec: "future", bitDepth: 12 } });
    const input = app.externalInput(publicationId);
    expect(input).toMatchObject({ endpoint: permit.endpoint, token: permit.token, state: "error", error: "external_video_format_unsupported" });
    expect(input?.unsupportedVideoFormat).toBeUndefined();
    expect(app.hasCapture(publicationId)).toBe(false);
    expect(app.captureId(independent)).toBe(captureId);
    const html = renderToStaticMarkup(createElement(ObsConnection, { input: input!, busy: false, onCancel() {} }));
    expect(html).toContain(t(lang, "channel.error.externalVideoFormatUnsupported").replaceAll(">", "&gt;"));
    const result = { sessionId: crypto.randomUUID(), relayOverride: 2, seq: 0, minValidSeq: 0, retained: null };
    socket.reply(result);
    await expect(capacity).resolves.toEqual(result);
    prepared(socket, publicationId);
    expect(app.externalInput(publicationId)?.state).toBe("prepared");
    expect(app.externalInput(publicationId)?.unsupportedVideoFormat).toBeUndefined();
    expect(app.externalInput(publicationId)?.error).toBeUndefined();
    const status = () => renderToStaticMarkup(createElement(ObsConnection, {
      input: app.externalInput(publicationId)!, busy: false, onCancel() {},
    }));
    expect(status()).toContain('role="status" data-tone="live"');
    expect(status()).toContain(t(lang, "screen.obsReceiving"));
    expect(app.startExternalInput(publicationId)).toMatchObject({ state: "prepared", publicationId });
    expect(status()).toContain('role="status" data-tone="busy"');
    for (const value of [permit.token, permit.endpoint]) expect(status()).toContain(`value="${value}"`);
    socket.receive({ type: "external_input_state", publicationId, state: "waiting" });
    expect(app.externalInput(publicationId)?.unsupportedVideoFormat).toBeUndefined();
    expect(status()).toContain('role="status" data-tone="busy"');
  } finally { app.close(); }
});

test("malformed H.264 diagnostic still retires App control", async () => {
  const { app, socket } = await setup();
  try {
    const publicationId = crypto.randomUUID();
    await arm(app, socket, publicationId);
    socket.receive({ type: "external_input_state", publicationId, state: "error", error: "external_video_format_unsupported",
      unsupportedVideoFormat: { codec: "h264", profileIdc: 256, constraintFlags: 0, levelIdc: 52 } });
    expect(app.connected).toBe(false);
  } finally { app.close(); }
});

test("unknown profile remains numeric and a generic error ignores unrelated format detail", () => {
  const format = { codec: "h264" as const, profileIdc: 153, constraintFlags: 0, levelIdc: 52 };
  const copy = (key: Parameters<typeof t>[1], vars?: Record<string, string>) => t("en", key, vars);
  const message = channelErrorPresentation("external_video_format_unsupported", copy, undefined, format).message!;
  expect(message).toContain("profile_idc=153");
  expect(message).not.toContain("Received H.264 High 10");
  const genericMessage = channelErrorPresentation("external_input_failed", copy, undefined, format).message;
  expect(genericMessage).toContain("streaming connection and log in OBS");
  expect(genericMessage).not.toMatch(/H\.264|NV12|profile_idc/);
  const level = channelErrorPresentation("external_video_format_unsupported", copy, undefined,
    { ...format, profileIdc: 100, levelIdc: 60 }).message;
  expect(level).toMatch(/High, Level 6\.0.*64003c.*5\.2.*frame rate/);
  expect(level).not.toContain("NV12");
  const offer = channelErrorPresentation("external_video_offer_unsupported", copy, undefined, format).message;
  expect(offer).toMatch(/offer.*H\.264/);
  expect(offer).not.toMatch(/Received|SPS/);
  expect(channelErrorPresentation("external_video_format_unsupported", copy, undefined,
    { ...format, levelIdc: 0 }).message).toContain("level_idc=0");
});
test("capture controls distinguish replaced, current and disconnected requests", async () => {
  const { app, socket } = await setup();
  try {
    const publicationId = crypto.randomUUID();
    await arm(app, socket, publicationId);
    const live = () => socket.receive({ type: "external_input_state", publicationId, state: "live",
      captureId: crypto.randomUUID(), sessionId: crypto.randomUUID(), codec: "h264" });
    live();
    const first = app.captureId(publicationId);
    const controls = [app.setCapturePaused(publicationId, true), app.setCaptureTitle(publicationId, "title"),
      app.setCaptureQuality(publicationId, DEFAULT_QUALITY_SETTINGS), app.inputPolicy(publicationId, { mode: "ask" }),
      app.inputShortcut(publicationId, 9), app.setSourceMicrophone(publicationId, "room", { enabled: true, deviceId: "", volume: 1 })];
    const requests = socket.sent.slice(-controls.length);
    expect(requests).toContainEqual(expect.objectContaining({ type: "input_shortcut", captureId: first }));
    live();
    const second = app.captureId(publicationId);
    expect(second).not.toBe(first);
    const next = [app.inputShortcut(publicationId, 9), app.inputPolicy(publicationId, { mode: "ask" })];
    const pending = socket.sent.slice(-2);
    expect(pending.map(request => request.captureId)).toEqual([second, second]);
    socket.receive({ id: pending[1].id, error: "input_permission_required" });
    for (const { id } of requests) socket.receive({ id, error: "capture_failed" });
    socket.receive({ id: pending[0].id, error: "input_shortcut_unavailable" });
    const results = await Promise.allSettled(controls);
    await expect(next[0]).rejects.toThrow("input_shortcut_unavailable");
    await expect(next[1]).rejects.toThrow("input_permission_required");
    expect(results).toEqual(controls.map(() => ({ status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) })));

    const current = app.setCapturePaused(publicationId, true);
    socket.receive({ id: socket.sent.at(-1)!.id, error: "capture_failed" });
    await expect(current).rejects.toThrow("capture_failed");
    const disconnected = app.setCapturePaused(publicationId, true);
    socket.close();
    await expect(disconnected).rejects.toThrow("app_disconnected");
  } finally { app.close(); }
});
