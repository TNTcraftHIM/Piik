import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DiagnosticScope, ReportProblemButton } from "../src/client/components/living/ReportProblem";
import { Btn, SwitchItem } from "../src/client/components/living/primitives";
import * as files from "../src/client/lib/download";
import { exportDiagnostics } from "../src/client/lib/diagnostic-export";
import { formatSelfCheckSummary } from "../src/client/lib/feedback-issue";
import * as selfCheck from "../src/client/lib/self-check";
import { receiveLinkedDiagnostic } from "../src/client/lib/linked-diagnostic";
import { AppDiagnosticPage } from "../src/client/pages/AppDiagnosticPage";
import { say } from "../src/client/ui/copy";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { mountReactDOM } from "./fixtures/react-dom";

const controls = vi.hoisted(() => ({ button: vi.fn(), toggle: vi.fn(), collect: vi.fn(), dialog: vi.fn() }));
vi.mock("../src/client/components/living/primitives", () => ({
  Btn: (props: ComponentProps<typeof Btn>) => { controls.button(props); return createElement("button", { id: props.id }); },
  SwitchItem: (props: unknown) => { controls.toggle(props); return null; },
}));
vi.mock("../src/client/channel/components/ChannelSettingsDialog", () => ({
  ChannelSettingsDialog: (props: { children: React.ReactNode; onClose(): void }) => {
    controls.dialog(props);
    return createElement("dialog", { open: true }, props.children);
  },
  ChannelSettingsActions: ({ lead, children }: { lead?: React.ReactNode; children: React.ReactNode }) => createElement("footer", null, lead, children),
}));
vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: unknown }) => children }));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => () => {} }));
vi.mock("../src/client/lib/debug", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/lib/debug")>(),
  exportBrowserDebug: (options: unknown) => controls.collect(options),
}));

beforeEach(() => {
  controls.button.mockClear(); controls.toggle.mockClear(); controls.collect.mockReset(); controls.dialog.mockClear();
  controls.collect.mockImplementation(async (options: { includeNetworkAddresses: boolean }) => JSON.stringify({
    partial: false, includeNetworkAddresses: options.includeNetworkAddresses,
    events: [{ scope: "capture", event: "retired-failure" }], state: [{ scope: "voice", event: "live-state" }],
  }));
  vi.stubGlobal("window", {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function downloader() { return vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => options?.outcome?.("dispatched")); }
const control = (cap: string) => controls.button.mock.calls.findLast(([props]) => props.cap === cap)?.[0] as ComponentProps<typeof Btn>;

const diagnosticInstance = crypto.randomUUID();
function linkedApp(controller = new AbortController(), port = 39721) {
  return { port, signal: controller.signal, diagnosticInstance };
}

function messagingWindow(peer: object, url: string) {
  const own = Object.assign(new EventTarget(), {
    open: vi.fn(() => peer), opener: peer, setInterval, clearInterval,
  });
  vi.stubGlobal("window", own);
  vi.stubGlobal("location", new URL(url));
  return (origin: string, source: unknown, data: unknown, transferred?: MessagePort[]) => {
    const ports = transferred ?? [{ postMessage: (peer as Window).postMessage, close: vi.fn() }];
    own.dispatchEvent(Object.assign(new Event("message"), { origin, source, data, ports }));
  };
}

test("one-click page export has address details off and reports a normally absent App", async () => {
  const download = downloader(), coverage = vi.fn(), outcome = vi.fn(), fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  await exportDiagnostics(undefined, false, new AbortController().signal, outcome, coverage);
  expect(controls.collect).toHaveBeenCalledWith({ includeNetworkAddresses: false });
  expect(fetch).not.toHaveBeenCalled(); expect(download).toHaveBeenCalledOnce();
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "not_connected" }, partial: false });
  expect(coverage).toHaveBeenCalledWith({ app: "not_connected", partial: false });
  expect(outcome).toHaveBeenLastCalledWith("dispatched");
});

test.each([false, true])("launcher collects its own page and passes the same address option (%s) with the App request", async includeNetworkAddresses => {
  const download = downloader(), coverage = vi.fn(); const fetch = vi.fn(async () => new Response("archive", { headers: { "X-Piik-Diagnostic-Partial": "true" } })); vi.stubGlobal("fetch", fetch);
  await exportDiagnostics(undefined, true, new AbortController().signal, vi.fn(), coverage, false, { includeNetworkAddresses });
  expect(controls.collect).toHaveBeenCalledWith({ includeNetworkAddresses });
  const [url, request] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/app-launcher/debug/export");
  expect(JSON.parse(request.body as string)).toMatchObject({ source: { mode: "local" }, options: { includeNetworkAddresses }, page: { includeNetworkAddresses,
    events: [{ event: "retired-failure" }], state: [{ event: "live-state" }] } });
  expect(coverage).toHaveBeenCalledWith({ app: "included", partial: true });
  expect(download.mock.calls[0][1]).toMatch(/^piik-app-.*\.zip$/);
});

test("linked export sends page data only to its local window and reports dispatch without claiming a save", async () => {
  const download = downloader(), outcome = vi.fn(), coverage = vi.fn();
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  const origin = "http://127.0.0.1:39721";
  const options = { includeNetworkAddresses: true };
  const exporting = exportDiagnostics(linkedApp(), false, new AbortController().signal, outcome, coverage, false, options);
  expect(window.open).toHaveBeenCalledWith(expect.objectContaining({ origin }), "_blank", "popup,width=420,height=260");
  options.includeNetworkAddresses = false;
  receive(origin, {}, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  receive("https://other.example", peer, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  await vi.waitFor(() => expect(outcome).toHaveBeenCalledWith("app-pending"));
  expect(peer.postMessage).not.toHaveBeenCalled();
  receive(origin, peer, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith({
    type: "piik-diagnostic-report",
    report: expect.objectContaining({ page: expect.objectContaining({ includeNetworkAddresses: true }), options: { includeNetworkAddresses: true } }),
  });
  receive(origin, peer, { type: "piik-diagnostic-result", state: "dispatched", partial: true });
  await exporting;
  expect(fetch).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(peer.close).not.toHaveBeenCalled();
  expect(coverage).toHaveBeenCalledWith({ app: "included", partial: true });
  expect(outcome).toHaveBeenLastCalledWith("dispatched");
});

function popupSocket() {
  const sent: unknown[] = [];
  class Socket {
    static OPEN = 1;
    readonly readyState = Socket.OPEN;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: unknown }) => void;
    close = vi.fn();
    send(text: string) { sent.push(JSON.parse(text)); }
    constructor(readonly url: string) { sockets.push(this); }
    receive(value: unknown) { this.onmessage?.({ data: value instanceof Blob ? value : JSON.stringify(value) }); }
  }
  const sockets: Socket[] = [];
  vi.stubGlobal("WebSocket", Socket);
  return { sockets, sent };
}

test.each(["complete", "disconnect", "truncated", "denied"] as const)(
  "only the verified popup socket handles the linked report and archive (%s)", async mode => {
    const { sockets, sent } = popupSocket();
    const opener = { postMessage: vi.fn(), closed: false };
    const scope = "https://approved.example:9443";
    messagingWindow(opener, "http://127.0.0.1:39721/app#diagnostic-v=2&diagnostic-from=" + encodeURIComponent(scope));
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const save = vi.fn();
    expect(receiveLinkedDiagnostic(controller.signal, save)).toBeDefined();
    const socket = sockets[0];
    expect(socket.url).toBe("ws://127.0.0.1:39721/api/app-launcher/debug/linked");
    socket.onopen!();
    expect(sent).toEqual([{ scope }]);
    socket.receive({ diagnosticInstance });
    const [ready, target, [port]] = opener.postMessage.mock.calls[0];
    expect(target).toBe(scope);
    expect(ready).toEqual({ type: "piik-diagnostic-ready-v2", diagnosticInstance });
    const report = { source: { mode: "local" }, page: { sample: true }, options: { includeNetworkAddresses: false } };
    port.postMessage({ type: "piik-diagnostic-report", report });
    if (mode === "disconnect") socket.onclose!();
    else {
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toEqual({ page: report.page, options: report.options });
      if (mode === "denied") socket.receive({ error: 403 });
      else {
        socket.receive({ partial: true });
        socket.receive(new Blob(["first"]));
        socket.receive(new Blob(["second"]));
        if (mode === "complete") socket.receive({ complete: true });
        socket.onclose!();
      }
    }
    expect(save).toHaveBeenCalledOnce();
    if (mode === "complete") {
      const [archive, reply] = save.mock.calls[0];
      expect(await archive.text()).toBe("firstsecond");
      reply("dispatched");
      expect(opener.postMessage.mock.calls[1]).toEqual([{ type: "piik-diagnostic-result", state: "dispatched", partial: true }, scope]);
    } else {
      expect(save.mock.calls[0][0]).toBeNull();
      expect(opener.postMessage.mock.calls[1][0].state).toBe("unavailable");
    }
    expect(sockets).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalled();
    port.close(); controller.abort();
  },
);

test.each(["missing", "other", "legacy"])("a same-port replacement cannot collect the page before socket closure (%s)", async change => {
  const download = downloader(), link = new AbortController();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  const origin = "http://127.0.0.1:39721";
  const target = change === "missing" ? { port: 39721, signal: link.signal } : linkedApp(link);
  const work = exportDiagnostics(target, false, new AbortController().signal, vi.fn(), vi.fn());
  if (change !== "missing") {
    const url = vi.mocked(window.open).mock.calls[0][0] as URL;
    expect(url.hash).toContain("diagnostic-v=2");
    expect(url.href).not.toContain(diagnosticInstance);
    receive(origin, peer, change === "other"
      ? { type: "piik-diagnostic-ready-v2", diagnosticInstance: crypto.randomUUID() }
      : { type: "piik-diagnostic-ready" });
  } else expect(window.open).not.toHaveBeenCalled();
  await work;
  expect(link.signal.aborted).toBe(false);
  expect(peer.postMessage).not.toHaveBeenCalled();
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({
    partial: true, app: { status: "unavailable", reason: "linked_app_unavailable" },
  });
});

test("a page from an earlier release is declined without its report being read", () => {
  const { sockets } = popupSocket();
  const opener = { postMessage: vi.fn(), closed: false }, site = "https://approved.example";
  const receive = messagingWindow(opener, "http://127.0.0.1:39721/app#diagnostic-from=" + encodeURIComponent(site));
  const save = vi.fn(), page = vi.fn();
  expect(receiveLinkedDiagnostic(new AbortController().signal, save)).toBeUndefined();
  expect(opener.postMessage.mock.calls).toEqual([[{ type: "piik-diagnostic-ready" }, site]]);
  const report = { type: "piik-diagnostic-report", get report() { return page(); } };
  receive("https://other.example", opener, report);
  receive(site, {}, report);
  expect(opener.postMessage).toHaveBeenCalledOnce();
  receive(site, opener, report);
  expect(opener.postMessage).toHaveBeenLastCalledWith({ type: "piik-diagnostic-result", state: "unavailable" }, site);
  receive(site, opener, report);
  expect(opener.postMessage).toHaveBeenCalledTimes(2);
  expect(page).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(0);
});
test.each(["", "1", "3"])("an unknown explicit diagnostic version (%s) cannot start either handoff", version => {
  const { sockets } = popupSocket();
  const opener = { postMessage: vi.fn(), closed: false };
  messagingWindow(opener, "http://127.0.0.1:39721/app#diagnostic-from=https%3A%2F%2Fapproved.example&diagnostic-v=" + version);
  expect(receiveLinkedDiagnostic(new AbortController().signal, vi.fn())).toBeUndefined();
  expect(opener.postMessage).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(0);
});

test.each(["original", "replacement", "closed before submission", "new session"])(
  "the archive stays on the popup's original transport (%s)", async change => {
    const { sockets, sent } = popupSocket();
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const download = downloader(), site = "https://approved.example";
    const link = new AbortController(), owner = new AbortController();
    const popup = { postMessage: vi.fn(), close: vi.fn(), closed: false };
    const receive = messagingWindow(popup, site);
    const parent = window;
    const work = exportDiagnostics(linkedApp(link), false, owner.signal, vi.fn(), vi.fn());
    const url = vi.mocked(parent.open).mock.calls[0][0] as URL;
    const opener = { closed: false, postMessage(data: unknown, target: string, ports: MessagePort[] = []) {
      expect(target).toBe(site);
      receive(url.origin, popup, data, ports);
    } };
    messagingWindow(opener, url.href);
    const save = vi.fn((_archive: Blob | null, reply: (state: files.DownloadOutcome) => void) => {
      if (_archive) reply("dispatched");
    });
    receiveLinkedDiagnostic(owner.signal, save);
    const socket = sockets[0];
    socket.onopen!();
    socket.receive({ diagnosticInstance: change === "replacement" ? crypto.randomUUID() : diagnosticInstance });
    vi.stubGlobal("window", parent);
    await vi.waitFor(() => expect(controls.collect).toHaveBeenCalledOnce());
    if (change === "closed before submission") socket.onclose!();
    if (change === "new session") link.abort();
    if (change === "original" || change === "new session") {
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      socket.receive({ partial: false });
      socket.receive(new Blob(["fixture"]));
      socket.receive({ complete: true });
      expect(save).toHaveBeenCalledOnce();
      expect(download).not.toHaveBeenCalled();
    } else {
      await work;
      expect(sent).toEqual([{ scope: site }]);
      expect(download).toHaveBeenCalledOnce();
      expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ partial: true, app: { status: "unavailable" } });
    }
    await work;
    expect(popup.postMessage).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    owner.abort();
  },
);


test("blocked popup saves only the page report without asking the App for an archive", async () => {
  const download = downloader(), coverage = vi.fn(), fetch = vi.fn();
  vi.stubGlobal("window", { open: () => null });
  vi.stubGlobal("location", new URL("https://approved.example/room"));
  vi.stubGlobal("fetch", fetch);
  await exportDiagnostics(linkedApp(), false, new AbortController().signal, vi.fn(), coverage);
  expect(fetch).not.toHaveBeenCalled();
  expect(coverage).toHaveBeenCalledWith({ app: "unavailable", partial: true });
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "unavailable", reason: "popup_blocked" }, partial: true });
});

test("linked fallback preserves the App response stage in the page-only report", async () => {
  const download = downloader(), coverage = vi.fn();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  const origin = "http://127.0.0.1:39721";
  const exporting = exportDiagnostics(linkedApp(), false, new AbortController().signal, vi.fn(), coverage);
  receive(origin, peer, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  await vi.waitFor(() => expect(peer.postMessage).toHaveBeenCalledOnce());
  const failure = { reason: "request_failed", stage: "archive-body", error: { name: "TypeError", message: "Reading [endpoint] failed" } };
  receive(origin, peer, { type: "piik-diagnostic-result", state: "unavailable", failure });
  await exporting;
  expect(peer.close).toHaveBeenCalledOnce();
  expect(coverage).toHaveBeenCalledWith({ app: "unavailable", partial: true });
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "unavailable", ...failure } });
});

test("App failure still downloads the available page from the launcher", async () => {
  const download = downloader(), coverage = vi.fn();vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
  await exportDiagnostics(undefined, true, new AbortController().signal, vi.fn(), coverage);
  expect(download).toHaveBeenCalledOnce();
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "unavailable", reason: "http_error", httpStatus: 500 }, partial: true, events: [{ event: "retired-failure" }] });
  expect(coverage).toHaveBeenCalledWith({ app: "unavailable", partial: true });
});

test.each(["request", "archive-body"] as const)("page fallback includes the redacted %s error after collection", async stage => {
  const download = downloader(), coverage = vi.fn();
  const failure = new TypeError("Reading https://fixture.invalid/private?token=secret failed");
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (stage === "request") throw failure;
    const response = new Response();
    vi.spyOn(response, "blob").mockRejectedValue(failure);
    return response;
  }));
  await exportDiagnostics(undefined, true, new AbortController().signal, vi.fn(), coverage);
  expect(controls.collect).toHaveBeenCalledOnce();
  expect(download).toHaveBeenCalledOnce();
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({
    app: {
      status: "unavailable", reason: "request_failed", stage,
      error: { name: "TypeError", message: "Reading [endpoint] failed" },
    },
    partial: true,
  });
  expect(coverage).toHaveBeenCalledWith({ app: "unavailable", partial: true });
});

test.each(["during collection", "after handoff", "after start", "explicit cancellation"])("a linked App disappears without a second download (%s)", async when => {
  const download = downloader(), coverage = vi.fn(), outcome = vi.fn();
  vi.useFakeTimers();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  if (when === "during collection") {
    controls.collect.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve("{}"), 600)));
  }
  const exporting = exportDiagnostics(linkedApp(), false, new AbortController().signal, outcome, coverage);
  receive("http://127.0.0.1:39721", peer, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  await vi.advanceTimersByTimeAsync(0);
  if (when === "after start" || when === "explicit cancellation") {
    receive("http://127.0.0.1:39721", peer, { type: "piik-diagnostic-result",
      state: when === "after start" ? "started" : "cancelled", partial: false });
  }
  peer.closed = true;
  await vi.advanceTimersByTimeAsync(1_000);
  await exporting;
  expect(outcome).toHaveBeenLastCalledWith(when === "explicit cancellation" ? "cancelled" : "unconfirmed");
  expect(peer.postMessage).toHaveBeenCalledTimes(when === "during collection" ? 0 : 1);
  expect(coverage).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

test("a local save error after receiving the ZIP never asks the opener to download a second report", async () => {
  const { root, container } = mountReactDOM();
  const opener = { postMessage: vi.fn(), closed: false }, site = "https://approved.example";
  messagingWindow(opener, "http://127.0.0.1:39721/app#diagnostic-v=2&diagnostic-from=" + encodeURIComponent(site));
  Object.assign(window, { document, HTMLIFrameElement: class {} });
  const { sockets, sent } = popupSocket();
  const download = vi.spyOn(files, "downloadBlob").mockImplementation(() => { throw new Error("save failed"); });
  try {
    await act(() => root.render(createElement(AppDiagnosticPage)));
    const socket = sockets[0];
    socket.onopen!();
    socket.receive({ diagnosticInstance });
    const [,, [port]] = opener.postMessage.mock.calls[0];
    port.postMessage({ type: "piik-diagnostic-report", report: { page: {}, options: { includeNetworkAddresses: false } } });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    port.close();
    socket.receive({ partial: false });
    socket.receive(new Blob(["archive"]));
    await act(() => socket.receive({ complete: true }));
    expect(download).toHaveBeenCalledOnce();
    expect(opener.postMessage).toHaveBeenLastCalledWith({ type: "piik-diagnostic-result", state: "failed", partial: false }, site);
    expect(container.textContent).toContain(say("debug.retryFromPage"));
  } finally { await act(() => root.unmount()); }
});

test.each(["pagehide", "cancel"])("the App window distinguishes loss from a cancelled pending request (%s)", async action => {
  const { root } = mountReactDOM();
  const opener = { postMessage: vi.fn(), closed: false }, site = "https://approved.example";
  messagingWindow(opener, "http://127.0.0.1:39721/app#diagnostic-v=2&diagnostic-from=" + encodeURIComponent(site));
  Object.assign(window, { document, HTMLIFrameElement: class {}, close: vi.fn() });
  const { sockets } = popupSocket();
  try {
    await act(() => root.render(createElement(AppDiagnosticPage)));
    sockets[0].onopen!();
    sockets[0].receive({ diagnosticInstance });
    if (action === "cancel") control("common.cancel").onClick?.();
    window.dispatchEvent(new Event("pagehide"));
    expect(sockets[0].close).toHaveBeenCalled();
    expect(opener.postMessage).toHaveBeenCalledTimes(2);
    expect(opener.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "piik-diagnostic-result", state: action === "cancel" ? "cancelled" : "unconfirmed",
    }), site);
  } finally { await act(() => root.unmount()); }
});

test.each([false, true])("page-only fallback records whether the linked report was sent (%s)", async ready => {
  const { exportBrowserDebug } = await vi.importActual<typeof import("../src/client/lib/debug")>("../src/client/lib/debug");
  controls.collect.mockImplementation(exportBrowserDebug);
  const download = downloader(), outcome = vi.fn();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  const controller = new AbortController();
  const exporting = exportDiagnostics(linkedApp(), false, controller.signal, outcome, vi.fn());
  await vi.waitFor(() => expect(outcome).toHaveBeenCalledWith("app-pending"));
  if (ready) receive("http://127.0.0.1:39721", peer, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  controller.abort();
  await expect(exporting).rejects.toMatchObject({ name: "AbortError" });
  await exportDiagnostics(linkedApp(), false, new AbortController().signal, vi.fn(), vi.fn(), true);
  expect(download).toHaveBeenCalledOnce();
  const report = JSON.parse(await download.mock.calls[0][0].text());
  expect(report.app.status).toBe("skipped");
  const exportEvents = (report.events as { scope: string; event: string; details: object }[])
    .filter(event => event.scope === "export");
  const opened = exportEvents.findLastIndex(event => event.event === "popup-opened");
  expect(opened).toBeGreaterThanOrEqual(0);
  expect(exportEvents.slice(opened)).toEqual([
    expect.objectContaining({ event: "popup-opened", details: {} }),
    ...(ready ? [expect.objectContaining({ event: "report-sent", details: {} })] : []),
  ]);
});

const redaction = () => controls.toggle.mock.lastCall![0] as ComponentProps<typeof SwitchItem>;

test.each([true, false])("the report dialog hides addresses by default and honors redaction (%s)", async redact => {
  const { root, container } = mountReactDOM();
  const download = downloader();
  try {
    await act(() => root.render(createElement(DiagnosticScope, {}, createElement(ReportProblemButton))));
    await act(() => { control("report.title").onClick?.({} as never); });
    expect(container.getElementsByTagName("dialog").length).toBe(1);
    expect(redaction().checked).toBe(true);
    expect(controls.button.mock.calls.some(([props]) => props.popoverTarget)).toBe(false);
    expect(controls.collect).not.toHaveBeenCalled();
    if (!redact) await act(() => { redaction().onChange(false); });
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    expect(controls.collect).toHaveBeenCalledWith({ includeNetworkAddresses: !redact });
    expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

test.each(["saved", "dispatched", "cancelled", "unconfirmed", "failed", "collection error"] as const)(
  "another export in the same dialog redacts addresses after %s", async outcome => {
    const { root } = mountReactDOM();
    if (outcome === "collection error") {
      controls.collect.mockRejectedValueOnce(new Error("fixture"));
      downloader();
    } else {
      vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => options?.outcome?.(outcome));
    }
    const start = (cap = "debug.exportAction") => act(async () => { control(cap).onClick?.(); });
    try {
      await act(() => root.render(createElement(DiagnosticScope, {}, createElement(ReportProblemButton))));
      await act(() => { control("report.title").onClick?.(); });
      await act(() => { redaction().onChange(false); });
      await start();
      expect(redaction().checked).toBe(true);
      await start(outcome === "failed" || outcome === "collection error" ? "common.retry" : "debug.exportAction");
      expect(controls.collect.mock.calls.map(([options]) => options.includeNetworkAddresses)).toEqual([true, false]);
    } finally { await act(() => root.unmount()); }
  },
);

test("the summary takes lost focus and the export action stays available", async () => {
  const { root, container } = mountReactDOM();
  downloader();
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation(tag => {
    const node = create(tag);
    return Object.assign(node, { focus() { Object.assign(document, { activeElement: node }); } });
  });
  Object.assign(document, { body: container });
  try {
    await act(() => root.render(createElement(DiagnosticScope, {}, createElement(ReportProblemButton))));
    expect(control("report.title").hasPopup).toBe("dialog");
    await act(() => { control("report.title").onClick?.(); });
    Object.assign(document, { activeElement: container });
    await act(() => { control("debug.exportAction").onClick?.(); });
    expect(document.activeElement?.getAttribute("aria-label")).toBe(say("report.summaryLabel"));
    expect(document.getElementById(control("debug.exportAction").id!)).toBeTruthy();
  } finally { await act(() => root.unmount()); }
});

test.each(["cancelled", "unconfirmed", "saved", "dispatched"] as const)(
  "the report dialog describes coverage only after delivery (%s)", async outcome => {
    const { root, container } = mountReactDOM();
    const delivered = outcome === "saved" || outcome === "dispatched";
    vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => options?.outcome?.(outcome));
    try {
      await act(() => root.render(createElement(DiagnosticScope, {}, createElement(ReportProblemButton))));
      await act(() => { control("report.title").onClick?.({} as never); });
      await act(() => { control("debug.exportAction").onClick?.({} as never); });
      expect(container.textContent?.includes(say("debug.pageOnlyNormal"))).toBe(delivered);
      if (outcome === "cancelled") {
        expect(container.textContent).toContain(say("debug.cancelled"));
      } else if (outcome === "unconfirmed") {
        expect(container.textContent).toContain(say("debug.unconfirmed"));
        expect(control("debug.exportAction").disabled).toBe(false);
        await act(async () => { control("debug.exportAction").onClick?.(); });
        expect(controls.collect).toHaveBeenCalledTimes(2);
      }
    } finally { await act(() => root.unmount()); }
  },
);

test.each([false, true])("a launcher download reports the actual archive scope (partial %s)", async partial => {
  const { root, container } = mountReactDOM();
  const download = downloader();
  vi.stubGlobal("fetch", async () => new Response("archive", { headers: { "X-Piik-Diagnostic-Partial": String(partial) } }));
  try {
    await act(() => root.render(createElement(DiagnosticScope, { value: { launcher: true } }, createElement(ReportProblemButton))));
    await act(() => { control("report.title").onClick?.(); });
    await act(() => { control("debug.exportAction").onClick?.(); });
    expect(download.mock.calls[0][1]).toMatch(/^piik-app-.*\.zip$/);
    expect(container.textContent).toContain(say(partial ? "debug.partial" : "debug.launcherAndApp"));
    expect(container.textContent).not.toContain(say(partial ? "debug.launcherAndApp" : "debug.partial"));
    expect(container.textContent).not.toContain(say("debug.pageAndApp"));
    expect(container.textContent).not.toContain(say("debug.saved"));
  } finally { await act(() => root.unmount()); }
});

test("a failed handoff window directs the reader back to the page with the retry action", async () => {
  const { root, container } = mountReactDOM();
  messagingWindow({}, "http://127.0.0.1:39721/app");
  Object.assign(window, { document, HTMLIFrameElement: class {} });
  try {
    await act(() => root.render(createElement(AppDiagnosticPage)));
    expect(container.textContent).toContain(say("debug.retryFromPage"));
    expect(control("common.close")).toBeDefined();
  } finally { await act(() => root.unmount()); }
});

test("slow App keeps the main action stable and offers page-only separately, without accepting the retired response", async () => {
  const { root, container } = mountReactDOM(), download = downloader();let reply!: (response: Response) => void;
  const fetch = vi.fn((_url: string, _request: RequestInit) => new Promise<Response>(resolve => { reply = resolve; }));vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await act(() => root.render(createElement(DiagnosticScope, { value: { launcher: true } }, createElement(ReportProblemButton))));
    await act(() => { control("report.title").onClick?.({} as never); });
    expect(redaction().checked).toBe(true);
    await act(() => { redaction().onChange(false); });
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    await act(() => { vi.advanceTimersByTime(LONG_WAIT_MS); });
    expect(control("debug.exportAction").disabled).toBe(true);
    expect(container.textContent).toContain(say("debug.appUnconfirmed"));
    expect(control("debug.pageOnly").disabled).toBeFalsy();
    await act(() => { control("debug.pageOnly").onClick?.({} as never); });
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "skipped" }, partial: true, includeNetworkAddresses: true });
    expect(container.textContent).toContain(say("debug.appSkipped"));
    await act(() => reply(new Response("retired archive")));
    expect(container.textContent).toContain(say("debug.appSkipped"));
    expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

const checked: selfCheck.SelfCheckResult = {
  page: { secureContext: true, webAssembly: true, webrtc: true, online: true },
  channel: { connection: "connected", siteStatus: "reused-connected" },
  app: { status: "not-connected" },
  iceGathering: { configMode: "stun", outcome: "host-only-with-ice",
    observed: { host: true, srflx: false, prflx: false, relay: false, udp: true, tcp: false }, gatheringComplete: true },
  suggestedTopics: ["strictNat"],
};
// The help beside a finding opens its guide the same way, so the issue link is the one that goes to GitHub.
const issueLink = (container: Element) => {
  const link = Array.from(container.getElementsByTagName("a")).find(anchor => anchor.getAttribute("href")?.startsWith("https://github.com/"))!;
  expect([link.getAttribute("target"), link.getAttribute("rel")]).toEqual(["_blank", "noopener noreferrer"]);
  return link.getAttribute("href")!;
};

test.each(["same", "reconnect", "switch", "clear", "same port"] as const)(
  "an App that becomes ready late receives a pending report only while still selected (%s)", async change => {
    const { root, container } = mountReactDOM();
    const popup = { postMessage: vi.fn(), close: vi.fn(), closed: false };
    const receive = messagingWindow(popup, "https://channel.test/");
    Object.assign(window, { document, HTMLIFrameElement: class {} });
    const origin = "http://127.0.0.1:39721";
    const download = downloader();
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected network request"); }));
    const link = new AbortController(), original = linkedApp(link);
    const render = (diagnosticApp?: typeof original, reconnecting = false) => act(() => root.render(createElement(DiagnosticScope,
      { value: { diagnosticApp, appConnected: !!diagnosticApp, appControlConnected: !!diagnosticApp,
        channelConnection: reconnecting ? "reconnecting" : "connected" } }, createElement(ReportProblemButton))));
    try {
      await render(original);
      await act(() => { control("report.title").onClick?.(); });
      await act(async () => { control("debug.exportAction").onClick?.(); });
      expect(window.open).toHaveBeenCalledWith(expect.objectContaining({ origin }), "_blank", expect.any(String));
      expect(control("debug.exportAction").busy).toBe(true);
      expect(popup.postMessage).not.toHaveBeenCalled();

      const selected = change === "same" || change === "reconnect";
      if (change === "reconnect") await render(original, true);
      if (!selected) await act(async () => link.abort());
      await render(selected ? original : change === "clear" ? undefined : linkedApp(undefined, change === "switch" ? 39722 : 39721));
      await act(async () => { receive(origin, popup, { type: "piik-diagnostic-ready-v2", diagnosticInstance }); });
      const reports = popup.postMessage.mock.calls.filter(([message]) => message.type === "piik-diagnostic-report");
      expect(reports).toHaveLength(selected ? 1 : 0);
      if (selected) {
        expect(reports[0][0].report.page).toMatchObject({ includeNetworkAddresses: false });
        expect(reports[0]).toHaveLength(1);
      }
      await act(async () => { receive(origin, popup, { type: "piik-diagnostic-result", state: "saved", partial: false }); });
      expect(container.textContent?.includes(say("debug.pageAndApp"))).toBe(selected);
      expect(window.open).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalled();
      if (selected) expect(download).not.toHaveBeenCalled();
      else {
        expect(popup.close).toHaveBeenCalledOnce();
        expect(download).toHaveBeenCalledOnce();
        expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "unavailable" }, partial: true });
        expect(container.textContent).toContain(say("debug.appUnavailable"));
      }
    } finally { await act(() => root.unmount()); }
  },
);

test("an App link lost while collecting cannot receive the report even when its popup was ready", async () => {
  const download = downloader(), controller = new AbortController(), peer = { postMessage: vi.fn(), close: vi.fn() };
  const receive = messagingWindow(peer, "https://channel.test/");
  const exporting = exportDiagnostics(linkedApp(controller), false, new AbortController().signal, vi.fn(), vi.fn());
  receive("http://127.0.0.1:39721", peer, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  controller.abort();
  await exporting;
  expect(peer.postMessage).not.toHaveBeenCalled();
  expect(download).toHaveBeenCalledOnce();
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ partial: true, app: { status: "unavailable" } });
});

test("closing the popup before the link drops does not start a fallback download", async () => {
  vi.useFakeTimers();
  const download = downloader(), outcome = vi.fn(), link = new AbortController();
  const popup = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  messagingWindow(popup, "https://channel.test/");
  const exporting = exportDiagnostics(linkedApp(link), false, new AbortController().signal, outcome, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  popup.closed = true;
  link.abort();
  await vi.advanceTimersByTimeAsync(250);
  await exporting;
  expect(outcome).toHaveBeenLastCalledWith("unconfirmed");
  expect(download).not.toHaveBeenCalled();
  expect(popup.postMessage).not.toHaveBeenCalled();
});

test("the original popup still owns a download already handed off when the App link ends", async () => {
  const download = downloader(), controller = new AbortController(), outcome = vi.fn();
  const peer = { postMessage: vi.fn(), close: vi.fn() };
  const receive = messagingWindow(peer, "https://channel.test/");
  const exporting = exportDiagnostics(linkedApp(controller), false, new AbortController().signal, outcome, vi.fn());
  const origin = "http://127.0.0.1:39721";
  receive(origin, peer, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
  await vi.waitFor(() => expect(peer.postMessage).toHaveBeenCalledOnce());
  controller.abort();
  await Promise.resolve();
  receive(origin, peer, { type: "piik-diagnostic-result", state: "saved", partial: false });
  await exporting;
  expect(outcome).toHaveBeenLastCalledWith("saved");
  expect(download).not.toHaveBeenCalled();
  expect(peer.close).not.toHaveBeenCalled();
});

test.each([
  ["Android App", true, undefined, "Piik App", "unavailable"],
  ["linked Android App", true, linkedApp(), "Piik App", "unavailable"],
  ["iframe", false, undefined, "Browser", "not_connected"],
] as const)("diagnostics distinguish the %s host from permission to collect App records", async (_, top, target, client, status) => {
  const { root, container } = mountReactDOM();
  const download = downloader(), open = vi.fn(() => null), fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("location", new URL("https://channel.test/"));
  Object.assign(window, { top: top ? window : {}, piikAndroidPickerHandoff: {}, open });
  Object.assign(document, { defaultView: window });
  try {
    await act(() => root.render(createElement(DiagnosticScope, { value: { diagnosticApp: target, appConnected: !!target } },
      createElement(ReportProblemButton))));
    await act(() => { control("report.title").onClick?.(); });
    expect.soft(new URL(issueLink(container)).searchParams.get("client")).toBe(client);
    await act(async () => { control("debug.exportAction").onClick?.(); });
    expect(fetch).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(target ? 1 : 0);
    expect(download).toHaveBeenCalledOnce();
    expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ partial: top, app: { status } });
    expect(container.textContent).toContain(say(top ? "debug.appUnavailable" : "debug.pageOnlyNormal"));
  } finally { await act(() => root.unmount()); }
});

test("Android still marks an explicit page-only export as skipped without an active link", async () => {
  Object.assign(window, { top: window, piikAndroidPickerHandoff: {} });
  const download = downloader();
  await exportDiagnostics(undefined, false, new AbortController().signal, vi.fn(), vi.fn(), true);
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ partial: true, app: { status: "skipped" } });
});

test("a cleared diagnostic destination never revives the launch port in the export or the issue", async () => {
  vi.spyOn(await import("../src/client/lib/app-launch"), "clientRuntimePort").mockReturnValue(39721);
  const { root, container } = mountReactDOM();
  const open = vi.fn(() => null), download = downloader();
  Object.assign(window, { open });
  Object.assign(document, { defaultView: window });
  vi.stubGlobal("location", new URL("https://channel.test/"));
  const render = (diagnosticApp?: "unavailable") => act(() => root.render(createElement(DiagnosticScope,
    { value: { diagnosticApp, appConnected: false } }, createElement(ReportProblemButton))));
  try {
    await render("unavailable");
    await act(() => { control("report.title").onClick?.({} as never); });
    expect(new URL(issueLink(container)).searchParams.get("client")).toBe("Browser + Piik App");
    await render();
    expect(new URL(issueLink(container)).searchParams.get("client")).toBe("Browser");
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    expect(open).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledOnce();
    expect(JSON.parse(await download.mock.calls[0][0].text()).app.status).toBe("not_connected");
  } finally { await act(() => root.unmount()); }
});

test("the issue link carries the failure's category and a check only the person ran, whatever the export did", async () => {
  const { root, container } = mountReactDOM();
  const writeText = vi.fn(async (_text: string) => {});
  Object.assign(window, { navigator: { clipboard: { writeText } } });
  Object.assign(document, { defaultView: window });
  const download = downloader();
  const run = vi.spyOn(selfCheck, "runSelfCheck").mockResolvedValue(checked);
  const scope = { channelConnection: "connected" as const, iceServers: [] };
  try {
    await act(() => root.render(createElement(DiagnosticScope, { value: scope },
      createElement(ReportProblemButton, { topic: "picture" }))));
    await act(() => { control("report.title").onClick?.({} as never); });
    const before = issueLink(container);
    const fields = new URL(before).searchParams;
    expect([fields.get("symptom"), fields.get("client")]).toEqual(["Video or screen share will not connect", "Browser"]);
    expect(fields.has("check-summary")).toBe(false);

    // Opening the dialog and exporting start no check, and the link stays as it was.
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    expect(download).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(issueLink(container)).toBe(before);

    await act(async () => { control("report.check.run").onClick?.({} as never); });
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][0]).toBe(scope);
    expect(container.textContent).toContain(say("report.check.addressesLocalOnly"));
    expect(container.textContent).toContain(say("report.check.included"));
    expect(new URL(issueLink(container)).searchParams.get("check-summary")).toBe(formatSelfCheckSummary(checked));

    const copy = controls.button.mock.calls.findLast(([props]) => props.title === "report.copy")?.[0] as ComponentProps<typeof Btn>;
    await act(async () => { copy.onClick?.(); });
    const copied = writeText.mock.calls[0][0];
    expect(copied).toContain(say("report.symptom.media-connect"));
    expect(copied).toContain(say("report.check.addressesLocalOnly"));
    expect(copied).not.toContain("https://");
  } finally { await act(() => root.unmount()); }
});

test("reopening from another trigger keeps the active report until the next visit", async () => {
  const { root, container } = mountReactDOM();
  let update!: (outcome: files.DownloadOutcome) => void;
  const download = vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => {
    update = options!.outcome!;
    update("requested");
  });
  const render = (topic: "picture" | "site") => act(() => root.render(createElement(DiagnosticScope, {},
    createElement(ReportProblemButton, { topic, key: topic }))));
  const open = () => act(() => { control("report.title").onClick?.({} as never); });
  const close = () => act(() => { controls.dialog.mock.lastCall![0].onClose(); });
  try {
    await render("picture");
    await open();
    const issue = issueLink(container);
    await act(() => { redaction().onChange(false); });
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    await close();
    await render("site");
    await open();
    expect(issueLink(container)).toBe(issue);
    expect(control("debug.exportAction").busy).toBe(true);
    expect(redaction().checked).toBe(false);
    await act(() => update("started"));
    expect(redaction().disabled).toBe(true);
    expect(redaction().checked).toBe(false);
    await act(() => update("saved"));
    expect(container.textContent).toContain(say("debug.pageOnlyNormal"));
    expect(container.textContent).toContain(say("report.symptom.media-connect"));
    await close();
    await open();
    expect(container.textContent).not.toContain(say("debug.pageOnlyNormal"));
    expect(redaction().checked).toBe(true);
    expect(new URL(issueLink(container)).searchParams.get("symptom")).toBe("Cannot open or connect to site");
    expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

test("closing the report stops a check that is still running", async () => {
  const { root } = mountReactDOM();
  let signal: AbortSignal | undefined;
  vi.spyOn(selfCheck, "runSelfCheck").mockImplementation((_scope, given) => { signal = given; return new Promise(() => {}); });
  try {
    await act(() => root.render(createElement(DiagnosticScope, { value: { channelConnection: "closed" as const } },
      createElement(ReportProblemButton))));
    await act(() => { control("report.title").onClick?.({} as never); });
    await act(() => { control("report.check.run").onClick?.({} as never); });
    expect(signal?.aborted).toBe(false);
    await act(() => { controls.dialog.mock.lastCall![0].onClose(); });
    expect(signal?.aborted).toBe(true);
  } finally { await act(() => root.unmount()); }
});

test("the launcher offers its own build and environment without a channel check", async () => {
  const { root, container } = mountReactDOM();
  const build = { version: "3.2.1", revision: "a1b2c3d4e5f6" };
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/141.0.0.0" });
  try {
    await act(() => root.render(createElement(DiagnosticScope, { value: { launcher: true, build } }, createElement(ReportProblemButton))));
    await act(() => { control("report.title").onClick?.({} as never); });
    expect(control("debug.exportAction")).toBeDefined();
    expect(control("report.check.run")).toBeUndefined();
    const fields = new URL(issueLink(container)).searchParams;
    expect(fields.get("version")).toBe("v3.2.1 (a1b2c3d)");
    expect(fields.get("client")).toBe("Piik App");
    expect(fields.get("environment")).toBe("Windows / Chrome 141");
    // The facts lead once the report is saved; before that the export does.
    expect(container.textContent).not.toContain("v3.2.1 (a1b2c3d)");
    downloader(); vi.stubGlobal("fetch", vi.fn(async () => new Response("archive")));
    await act(async () => { control("debug.exportAction").onClick?.({} as never); });
    await vi.waitFor(() => expect(container.textContent).toContain("v3.2.1 (a1b2c3d)"));
    expect(container.textContent).toContain("Piik App");
    expect(container.textContent).toContain("Windows / Chrome 141");
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test.each(["cancelled", "unconfirmed"])("a popup result during collection stays terminal (%s)", async state => {
  const download = downloader(), outcome = vi.fn();
  const popup = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(popup, "https://approved.example/room");
  const work = exportDiagnostics(linkedApp(), false, new AbortController().signal, outcome, vi.fn());
  receive("http://127.0.0.1:39721", popup, { type: "piik-diagnostic-result", state, partial: false });
  await work;
  expect(outcome).toHaveBeenLastCalledWith(state);
  expect(popup.postMessage).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

test("a popup that cannot open still leaves a page report", async () => {
  const download = downloader();
  messagingWindow({}, "https://approved.example/room");
  vi.mocked(window.open).mockImplementationOnce(() => { throw new DOMException("denied", "SecurityError"); });
  await exportDiagnostics(linkedApp(), false, new AbortController().signal, vi.fn(), vi.fn());
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ partial: true, app: { reason: "popup_blocked" } });
});

test("a silent popup never receives the report after the handshake deadline", async () => {
  vi.useFakeTimers();
  const download = downloader(), owner = new AbortController();
  const popup = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(popup, "https://approved.example/room");
  const work = exportDiagnostics(linkedApp(), false, owner.signal, vi.fn(), vi.fn());
  try {
    await vi.advanceTimersByTimeAsync(31_000);
    receive("http://127.0.0.1:39721", popup, { type: "piik-diagnostic-ready-v2", diagnosticInstance });
    expect(popup.postMessage).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledOnce();
    expect(popup.close).toHaveBeenCalledOnce();
  } finally { owner.abort(); await work.catch(() => {}); }
});
