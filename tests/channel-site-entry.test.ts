import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ChannelSiteEntry } from "../src/client/channel/components/ChannelSiteEntry";
import { StageShareButton } from "../src/client/pages/room-workspace/RoomOverview";
import { ChannelRoomPage } from "../src/client/pages/ChannelPage";
import type { ChannelController } from "../src/client/channel/types";
import * as diagnosticExport from "../src/client/lib/diagnostic-export";
import { channelErrorPresentation } from "../src/client/ui/error-presentation";
import { currentSiteHealth } from "../src/client/channel/site-health";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

// The hook's clock is held by the picture caption's test; here only what the entry shows on either side of it.
const longWait = vi.hoisted(() => ({ reached: false, recent: undefined as number | undefined }));
vi.mock("../src/client/ui/long-wait", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/ui/long-wait")>(),
  useLongWait: (since: number | undefined) => since !== undefined && since !== longWait.recent && longWait.reached,
}));
vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/channel/components/ChannelSettingsDialog", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/channel/components/ChannelSettingsDialog")>(),
  ChannelSettingsDialog: ({ children }: { children: React.ReactNode }) => createElement("dialog", { open: true }, children),
  ChannelSettingsActions: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); longWait.reached = false; longWait.recent = undefined; });

it("offers the site check and the matching official guide after a failed first connection", () => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const html = renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection: "reconnecting", error: null, reconnect: vi.fn(), canReplaceAttempt: () => true },
    failure: { message: "Connection failed", connectionHelp: true },
  }));
  expect(html).toContain("<details");
  expect(html).toContain('href="https://piik.tv/docs/troubleshooting.html#the-page-opens-but-the-site-will-not-connect"');
});

it.each(["connecting", "reconnecting"] as const)("shows the previous session timeout during %s", connection => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const error = "session_expired";
  const html = renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection, error, reconnect: vi.fn(), canReplaceAttempt: () => true },
    failure: channelErrorPresentation(error, (key, vars) => t("en", key, vars)),
  }));
  expect(html).toContain(`role="alert">${t("en", "channel.error.sessionExpired")}</p>`);
  // After a failed attempt the heading says that this is another one.
  const title = t("en", connection === "connecting" ? "channel.siteEntry.connecting" : "channel.previewPage.reconnecting");
  expect(html).toContain(`<h1 id="c3-site-entry-title">${title}</h1>`);
  expect(html).toContain(`role="status" class="visually-hidden">${title}</p>`);
});

it("says a first connection is taking long and offers the site check and a new attempt, with no failure to go by", () => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const render = (connection: "connecting" | "closed", replaceable = true) => renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection, error: null, reconnect: vi.fn(), canReplaceAttempt: () => replaceable },
    failure: { message: "", connectionHelp: false },
  }));
  const slow = t("en", "common.waitingLong"), reconnect = `aria-label="${t("en", "channel.siteEntry.reconnect")}"`;
  const waiting = render("connecting");
  expect(waiting).not.toContain(slow);
  expect(waiting).not.toContain("<details");
  expect(waiting).not.toContain(reconnect);
  expect(waiting).toContain('class="lr-waiting-caption"');
  longWait.reached = true;
  expect(render("connecting")).not.toContain(t("en", "waitingGame.invite"));
  vi.stubGlobal("window", { __piikWaitingGame: { lend: vi.fn() } });
  const long = render("connecting");
  expect(long).toMatch(new RegExp(`<p role="status">${slow}<span[^>]*>${t("en", "waitingGame.invite")}</span></p>`));
  expect(long).not.toContain('class="lr-waiting-caption"');
  expect(long).toContain(t("en", "channel.siteEntry.connectionHelp"));
  expect(long).toContain(`<h1 id="c3-site-entry-title">${t("en", "channel.siteEntry.connecting")}</h1>`);
  expect(long).toContain(reconnect);
  // An attempt that sent a one-time App ticket keeps waiting: a new one could not be admitted.
  expect(render("connecting", false)).not.toContain(reconnect);
  // The line belongs to the wait: an ended attempt shows its own verdict.
  const closed = render("closed");
  expect(closed).not.toContain(slow);
  expect(closed).not.toContain('class="lr-waiting-caption"');
});

it("only a long wait after sending a guest Join explains the risk of reconnecting", () => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const render = (guestJoinSentAt?: number, restoring = false) => renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection: "connecting", error: null, reconnect: vi.fn(), canReplaceAttempt: () => true, guestJoinSentAt },
    failure: { message: "", connectionHelp: false }, restoring,
  }));
  const notice = t("en", "channel.siteEntry.guestJoinWait");
  longWait.reached = true;
  longWait.recent = 42;
  expect(render()).not.toContain(notice);
  expect(render(42)).toContain(t("en", "common.waitingLong"));
  expect(render(42)).not.toContain(notice);
  expect(render(0, true)).not.toContain(notice);
  vi.stubGlobal("window", { __piikWaitingGame: { lend: vi.fn() } });
  const guest = render(0);
  expect(guest).toContain(notice);
  expect(guest).toContain(t("en", "waitingGame.invite"));
  expect(guest).toContain(t("en", "channel.siteEntry.reconnect"));
});

it.each(["launch_unconfirmed", "invalid_owner_key"])("a one-time link cannot be retried from the failed entry (%s)", error => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const failure = channelErrorPresentation(error, (key, vars) => t("en", key, vars));
  const html = renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection: "closed", error, reconnect: vi.fn(), canReplaceAttempt: () => false }, failure,
  }));
  expect(html).toContain("Reopen the channel");
  expect(html).not.toContain(`aria-label="${t("en", "channel.siteEntry.reconnect")}"`);
  expect(html).toContain(`aria-label="${t("en", "report.title")}"`);
});

it.each([["launch_unconfirmed", true], ["invalid_owner_key", false]] as const)("an identity saved in this browser reconnects after a refused launch, not with a wrong key (%s)", (error, offered) => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const html = renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection: "closed", error, reconnect: vi.fn(), canReplaceAttempt: () => true },
    failure: channelErrorPresentation(error, (key, vars) => t("en", key, vars)),
  }));
  expect(html.includes(`aria-label="${t("en", "channel.siteEntry.reconnect")}"`)).toBe(offered);
});

it.each([
  ["domain_restore_unconfirmed", "channel.error.domainRestoreUnconfirmed"],
  ["domain_restored_connection_failed", "channel.error.domainRestoredConnectionFailed"],
] as const)("shows %s and offers reconnect from the site entry", (error, message) => {
  setCopy({ lang: "zh" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const html = renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection: "closed", error, reconnect: vi.fn(), canReplaceAttempt: () => true },
    failure: channelErrorPresentation(error, (key, vars) => t("zh", key, vars)),
  }));
  expect(html).toContain(`role="alert">${t("zh", message)}</p>`);
  expect(html).toContain(`aria-label="${t("zh", "channel.siteEntry.reconnect")}"`);
  expect(html).toContain('aria-label="' + t("zh", "report.title") + '"');
});

it.each([
  ["page_update_required", "channel.error.pageUpdateRequired", "common.refresh"],
  ["domain_update_required", "channel.error.domainUpdateRequired", "channel.siteEntry.reconnect"],
  ["forbidden", "channel.error.forbidden", "channel.siteEntry.reconnect"],
  ["invalid_credential", "channel.error.invalidCredential", "channel.siteEntry.reconnect"],
] as const)("shows the required recovery action for %s", (error, message, action) => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const html = renderToStaticMarkup(createElement(ChannelSiteEntry, {
    channel: { connection: "closed", error, reconnect: vi.fn(), canReplaceAttempt: () => true },
    failure: channelErrorPresentation(error, (key, vars) => t("en", key, vars)),
  }));
  expect(html).toContain('role="alert">' + t("en", message) + "</p>");
  expect(html).toContain('aria-label="' + t("en", action) + '"');
  if (error === "page_update_required") expect(html).not.toContain(t("en", "channel.siteEntry.connectionAdvice"));
  expect(html).toContain('aria-label="' + t("en", "report.title") + '"');
});

it("checks only the current origin and recognizes the Domain response", async () => {
  vi.stubGlobal("location", new URL("https://site.invalid/invitation?room=private#owner=private"));
  const request = vi.fn()
    .mockResolvedValueOnce(new Response("piik-channel"))
    .mockResolvedValueOnce(new Response("<html>Proxy page</html>"))
    .mockResolvedValueOnce(new Response("piik-channel", { status: 503 }))
    .mockRejectedValueOnce(new Error("unreachable"));
  vi.stubGlobal("fetch", request);
  const signal = new AbortController().signal;
  expect(await currentSiteHealth(signal)).toBe("responded");
  expect(request).toHaveBeenCalledWith(new URL("https://site.invalid/healthz"), expect.objectContaining({
    mode: "same-origin", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
  }));
  expect(await currentSiteHealth(signal)).toBe("unreachable");
  expect(await currentSiteHealth(signal)).toBe("unavailable");
  expect(await currentSiteHealth(signal)).toBe("unreachable");
});

it.each([
  [503, null, "unavailable"], [503, "unknown", "unavailable"], [503, "busy, busy", "unavailable"],
  [503, "busy", "busy"], [502, "busy", "unavailable"], [429, null, "unavailable"],
  [403, "busy", "unreachable"], [200, "busy", "unreachable"],
  [404, "offline", "offline"], [404, null, "unreachable"], [503, "offline", "unavailable"],
] as const)("checks an empty HTTP %i response with a tunnel status of %s", async (status, marker, expected) => {
  vi.stubGlobal("location", new URL("https://site.invalid"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status, headers: marker ? { "piik-tunnel-status": marker } : undefined })));
  expect(await currentSiteHealth(new AbortController().signal)).toBe(expected);
});

it("stops reading a response as soon as it differs from the site marker", async () => {
  vi.stubGlobal("location", new URL("https://site.invalid"));
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("piik-channel-extra")); },
    cancel,
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  expect(await currentSiteHealth(new AbortController().signal)).toBe("unreachable");
  expect(cancel).toHaveBeenCalledOnce();
});

it("keeps the share trigger mounted and blocks it until the room and channel are back", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const onClick = vi.fn();
  const render = (connected: boolean, available?: boolean, busy = false) =>
    act(() => root.render(createElement(StageShareButton, { connected, available, busy, onClick })));
  const button = () => container.getElementsByTagName("button")[0]!;
  try {
    await render(true, true);
    const trigger = button();
    const action = t("en", "host.start");
    for (const connected of [true, false]) {
      await render(connected, false);
      expect(button()).toBe(trigger);
      expect(trigger.hasAttribute("disabled")).toBe(false);
      expect(trigger.getAttribute("aria-disabled")).toBe("true");
      expect(trigger.getAttribute("aria-label")).toBe(t("en", connected ? "screen.actionWhenRoomOnline" : "screen.actionAfterReconnect", { action }));
      await act(async () => { dispatch("click", trigger); });
    }
    await render(true, undefined, true);
    await act(async () => { dispatch("click", trigger); });
    expect(onClick).not.toHaveBeenCalled();
    for (const available of [true, undefined]) {
      await render(true, available);
      expect(button()).toBe(trigger);
      expect(trigger.hasAttribute("aria-disabled")).toBe(false);
      await act(async () => { dispatch("click", trigger); });
    }
    expect(onClick).toHaveBeenCalledTimes(2);
  } finally { await act(() => root.unmount()); }
});

it("releases the retry button when a slow connection ends in a refusal", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  vi.stubGlobal("location", new URL("https://site.invalid/"));
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("piik-channel")));
  const reconnect = vi.fn();
  const render = (connection: "connecting" | "closed") => act(() => {
    root.render(createElement(ChannelSiteEntry, {
      channel: { connection, error: connection === "closed" ? "disconnected" : null, reconnect, canReplaceAttempt: () => true },
      failure: { message: "Connection failed", connectionHelp: true },
    }));
  });
  const button = () => Array.from(container.getElementsByTagName("button"))
    .find(element => element.getAttribute("aria-label") === t("en", "channel.siteEntry.reconnect"))!;
  try {
    longWait.reached = true;
    await render("connecting");
    const now = vi.spyOn(performance, "now").mockReturnValue(42);
    longWait.recent = 42;
    await act(() => dispatch("click", button()));
    expect(reconnect).toHaveBeenCalledOnce();
    expect(button().getAttribute("aria-busy")).toBe("true");
    await render("closed");
    expect(button().hasAttribute("aria-busy")).toBe(false);
    expect(button().hasAttribute("aria-disabled")).toBe(false);
    now.mockRestore();
  } finally { await act(() => root.unmount()); }
});

it("keeps a single report available from a slow join through failure without a live App link", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  vi.stubGlobal("location", new URL("https://site.invalid/"));
  vi.stubGlobal("history", { state: null });
  Object.assign(window, {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    setInterval: globalThis.setInterval.bind(globalThis), clearInterval: globalThis.clearInterval.bind(globalThis),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  Object.assign(document, { defaultView: window, querySelectorAll: () => [], getElementById: () => null, hasFocus: () => true, title: "" });
  const exportSpy = vi.spyOn(diagnosticExport, "exportDiagnostics").mockImplementation(async (_port, _launcher, _signal, onState) => {
    onState?.("saved");
  });
  const makeChannel = (connection: ChannelController["connection"], error: string | null) => ({
    state: null, self: null, sessionId: null, connection, error,
    diagnosticApp: "unavailable",
    pending: new Set<string>(), streams: new Map(), profiles: new Map(),
    roomOpenFailures: new Map(), ownedScreens: new Set<string>(), localScreens: new Set<string>(),
    watchPlayers: new Map(), interactionsByRoom: new Map(), sourceReactions: new Map(),
    screenInputs: new Map(), inputChannels: new Map(), remoteControls: new Map(),
    readByRoom: {}, messagesByRoom: {},
    voiceMicrophonePending: () => false, toggleVoiceShortcut: () => false,
    voiceTransmission: { mode: "open" },
    shareTargets: () => [], receiveStage: () => undefined,
    sourceAudio: () => undefined, sourceMicrophone: () => undefined,
    screenPreviewFailure: () => undefined, screenPlaybackError: () => undefined, sourceSound: () => undefined, setSourceSound: () => {},
    externalInput: () => undefined, browserCapturePreparation: () => undefined,
    watchEmbedPreparation: () => undefined, sourceSelectionCommitting: () => false,
    setConversationPopout: vi.fn(), reopenRoom: vi.fn().mockResolvedValue(undefined),
    cancelScreenSelection: vi.fn().mockResolvedValue(undefined),
    browse: vi.fn(), reconnect: vi.fn(), canReplaceAttempt: () => true, clearError: vi.fn(),
  }) as unknown as ChannelController;
  const exportButtons = () => Array.from(container.getElementsByTagName("button"))
    .filter(button => button.textContent === t("en", "report.title"));
  const exportReport = () => Array.from(container.getElementsByTagName("dialog")[0]!.getElementsByTagName("button"))
    .find(button => button.textContent === t("en", "debug.exportAction"))!;
  const render = (connection: ChannelController["connection"], error: string | null) => act(() => {
    root.render(createElement(ChannelRoomPage, {
      channel: makeChannel(connection, error),
      selected: "", onSelect: () => {}, appControl: null, layout: "full", onLayoutChange: () => {},
    }));
  });
  try {
    await render("connecting", null);
    expect(container.getElementsByTagName("header")).toHaveLength(0);
    expect(exportButtons()).toHaveLength(0);
    longWait.reached = true;
    await render("connecting", null);
    expect(exportButtons()).toHaveLength(1);
    const waitingButton = exportButtons()[0];
    await act(() => dispatch("click", waitingButton));
    expect(exportSpy).not.toHaveBeenCalled();
    await act(() => dispatch("click", exportReport()));
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy.mock.calls[0][0]).toBe("unavailable");

    // Network failure (with SiteConnectionHelp): still the same one report entry, with the missing App accounted for.
    exportSpy.mockClear();
    await render("closed", "disconnected");
    expect(container.getElementsByTagName("details")).toHaveLength(1);
    expect(exportButtons()).toHaveLength(1);
    expect(exportButtons()[0]).toBe(waitingButton);
    // A saved report leads to the issue; coming back to the entry starts again from the export.
    await act(() => dispatch("click", waitingButton));
    await act(() => dispatch("click", exportReport()));
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy.mock.calls[0][0]).toBe("unavailable");

    // Non-network failure (without SiteConnectionHelp): still one report entry, with the missing App accounted for.
    exportSpy.mockClear();
    await render("closed", "page_update_required");
    expect(exportButtons()).toHaveLength(1);
    expect(exportButtons()[0]).toBe(waitingButton);
    await act(() => dispatch("click", waitingButton));
    await act(() => dispatch("click", exportReport()));
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy.mock.calls[0][0]).toBe("unavailable");

    // A successful reconnect can retire the feedback button while the App is still saving.
    const dialog = container.getElementsByTagName("dialog")[0];
    exportSpy.mockImplementationOnce(async (_port, _launcher, _signal, onState) => onState("started"));
    await act(() => dispatch("click", exportReport()));
    const [, , signal, finish] = exportSpy.mock.calls[1];
    longWait.reached = false;
    await render("connecting", null);
    expect(exportButtons()).toHaveLength(0);
    expect(signal.aborted).toBe(false);
    expect(container.getElementsByTagName("dialog")[0]).toBe(dialog);
    await act(() => finish("unconfirmed"));
    expect(container.textContent).toContain(t("en", "debug.unconfirmed"));
  } finally {
    await act(() => root.unmount());
  }
});
