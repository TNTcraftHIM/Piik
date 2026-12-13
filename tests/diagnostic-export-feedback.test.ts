import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DiagnosticsButton } from "../src/client/components/living/Header";
import { Btn } from "../src/client/components/living/primitives";
import * as files from "../src/client/lib/download";
import { downloadAppDiagnostic, exportDiagnostics } from "../src/client/lib/diagnostic-export";
import { receiveLinkedDiagnostic } from "../src/client/lib/linked-diagnostic";
import { say } from "../src/client/ui/copy";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { mountReactDOM } from "./fixtures/react-dom";

const controls = vi.hoisted(() => ({ button: vi.fn(), notice: vi.fn(), option: vi.fn(), collect: vi.fn() }));
vi.mock("../src/client/components/living/primitives", () => ({
  Btn: (props: unknown) => { controls.button(props); return null; },
  Pill: (props: unknown) => { controls.notice(props); return null; },
  SwitchItem: (props: unknown) => { controls.option(props); return null; },
}));
vi.mock("../src/client/channel/components/ChannelSettingsDialog", () => ({
  ChannelSettingsDialog: ({ children }: { children: React.ReactNode }) => createElement("dialog", { open: true }, children),
  ChannelSettingsActions: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: unknown }) => children }));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => () => {} }));
vi.mock("../src/client/lib/debug", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/lib/debug")>(),
  exportBrowserDebug: (options: unknown) => controls.collect(options),
}));

beforeEach(() => {
  controls.button.mockClear(); controls.notice.mockClear(); controls.option.mockClear(); controls.collect.mockReset();
  controls.collect.mockImplementation(async (options: { includeNetworkAddresses: boolean }) => JSON.stringify({
    partial: false, includeNetworkAddresses: options.includeNetworkAddresses,
    events: [{ scope: "capture", event: "retired-failure" }], state: [{ scope: "voice", event: "live-state" }],
  }));
  vi.stubGlobal("window", {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function downloader() { return vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => options?.outcome?.("dispatched")); }
const control = (cap: string) => controls.button.mock.calls.findLast(([props]) => props.cap === cap)?.[0] as ComponentProps<typeof Btn>;

function messagingWindow(peer: object, url: string) {
  const own = Object.assign(new EventTarget(), {
    open: vi.fn(() => peer), opener: peer, setInterval, clearInterval,
  });
  vi.stubGlobal("window", own);
  vi.stubGlobal("location", new URL(url));
  return (origin: string, source: unknown, data: unknown) =>
    own.dispatchEvent(Object.assign(new Event("message"), { origin, source, data }));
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
  const exporting = exportDiagnostics(39721, false, new AbortController().signal, outcome, coverage, false, options);
  expect(window.open).toHaveBeenCalledWith(expect.objectContaining({ origin }), "_blank", "popup,width=420,height=260");
  options.includeNetworkAddresses = false;
  receive(origin, {}, { type: "piik-diagnostic-ready" });
  receive("https://other.example", peer, { type: "piik-diagnostic-ready" });
  await vi.waitFor(() => expect(outcome).toHaveBeenCalledWith("app-pending"));
  expect(peer.postMessage).not.toHaveBeenCalled();
  receive(origin, peer, { type: "piik-diagnostic-ready" });
  expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith({
    type: "piik-diagnostic-report",
    report: expect.objectContaining({ page: expect.objectContaining({ includeNetworkAddresses: true }), options: { includeNetworkAddresses: true } }),
  }, origin);
  receive(origin, peer, { type: "piik-diagnostic-result", state: "dispatched", partial: true });
  await exporting;
  expect(fetch).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(peer.close).not.toHaveBeenCalled();
  expect(coverage).toHaveBeenCalledWith({ app: "included", partial: true });
  expect(outcome).toHaveBeenLastCalledWith("dispatched");
});

test("local window supplies exact message origin and never returns archive bytes to the opener", async () => {
  const download = downloader();
  const fetch = vi.fn(async (_path: string, _request: RequestInit) => new Response("archive"));
  vi.stubGlobal("fetch", fetch);
  const opener = { postMessage: vi.fn(), closed: false };
  const site = "https://approved.example:9443";
  const send = messagingWindow(opener, "http://127.0.0.1:39721/app#diagnostic-from=" + encodeURIComponent(site));
  const signal = new AbortController().signal;
  let finished: ReturnType<typeof downloadAppDiagnostic> | undefined;
  expect(receiveLinkedDiagnostic(signal, (report, scope, reply) => {
    finished = downloadAppDiagnostic(report, { mode: "linked", scope }, signal, state => reply(state, false), () => {});
  })).toBe(true);
  const report = { type: "piik-diagnostic-report", report: {
    mode: "local", source: { mode: "local" }, scope: "https://other.example",
    page: { sample: true }, options: { includeNetworkAddresses: false },
  }};
  send(site, {}, report);
  send("https://approved.example", opener, report);
  expect(fetch).not.toHaveBeenCalled();
  send(site, opener, report);
  send(site, opener, report);
  expect(finished).toBeDefined();
  await finished;
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][0]).toBe("/api/app-launcher/debug/export");
  expect(JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)).toEqual({
    source: { mode: "linked", scope: site }, page: { sample: true }, options: { includeNetworkAddresses: false },
  });
  expect(await download.mock.calls[0][0].text()).toBe("archive");
  expect(opener.postMessage.mock.calls).toEqual([
    [{ type: "piik-diagnostic-ready" }, site],
    [{ type: "piik-diagnostic-result", state: "dispatched", partial: false }, site],
  ]);
});

test("blocked popup saves only the page report without asking the App for an archive", async () => {
  const download = downloader(), coverage = vi.fn(), fetch = vi.fn();
  vi.stubGlobal("window", { open: () => null });
  vi.stubGlobal("location", new URL("https://approved.example/room"));
  vi.stubGlobal("fetch", fetch);
  await exportDiagnostics(39721, false, new AbortController().signal, vi.fn(), coverage);
  expect(fetch).not.toHaveBeenCalled();
  expect(coverage).toHaveBeenCalledWith({ app: "unavailable", partial: true });
  expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "unavailable", reason: "popup_blocked" }, partial: true });
});

test("linked fallback preserves the App response stage in the page-only report", async () => {
  const download = downloader(), coverage = vi.fn();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  const origin = "http://127.0.0.1:39721";
  const exporting = exportDiagnostics(39721, false, new AbortController().signal, vi.fn(), coverage);
  receive(origin, peer, { type: "piik-diagnostic-ready" });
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
  await exportDiagnostics(39721, true, new AbortController().signal, vi.fn(), coverage);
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
  await exportDiagnostics(39721, true, new AbortController().signal, vi.fn(), coverage);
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

test("closing a linked App export before download cancels without a second page download", async () => {
  const download = downloader(), coverage = vi.fn(), outcome = vi.fn();
  vi.useFakeTimers();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  const exporting = exportDiagnostics(39721, false, new AbortController().signal, outcome, coverage);
  receive("http://127.0.0.1:39721", peer, { type: "piik-diagnostic-ready" });
  await vi.advanceTimersByTimeAsync(0);
  expect(peer.postMessage).toHaveBeenCalledOnce();
  peer.closed = true;
  await vi.advanceTimersByTimeAsync(250);
  await exporting;
  expect(outcome).toHaveBeenLastCalledWith("cancelled");
  expect(coverage).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

test.each([false, true])("page-only fallback records whether the linked report was sent (%s)", async ready => {
  const { exportBrowserDebug } = await vi.importActual<typeof import("../src/client/lib/debug")>("../src/client/lib/debug");
  controls.collect.mockImplementation(exportBrowserDebug);
  const download = downloader(), outcome = vi.fn();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  const controller = new AbortController();
  const exporting = exportDiagnostics(39721, false, controller.signal, outcome, vi.fn());
  await vi.waitFor(() => expect(outcome).toHaveBeenCalledWith("app-pending"));
  if (ready) receive("http://127.0.0.1:39721", peer, { type: "piik-diagnostic-ready" });
  controller.abort();
  await expect(exporting).rejects.toMatchObject({ name: "AbortError" });
  await exportDiagnostics(39721, false, new AbortController().signal, vi.fn(), vi.fn(), true);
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

test.each([true, false])("the report dialog hides addresses by default and honors redaction (%s)", async redact => {
  const { root, container } = mountReactDOM();
  const download = downloader();
  try {
    await act(() => root.render(createElement<NonNullable<ComponentProps<typeof DiagnosticsButton>>>(DiagnosticsButton, {
      launcher: false,
    })));
    await act(() => { control("debug.export").onClick?.({} as never); });
    expect(container.getElementsByTagName("dialog").length).toBe(1);
    expect(controls.option.mock.lastCall?.[0].checked).toBe(true);
    expect(controls.button.mock.calls.some(([props]) => props.popoverTarget)).toBe(false);
    expect(controls.collect).not.toHaveBeenCalled();
    if (!redact) await act(() => controls.option.mock.lastCall![0].onChange(false));
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    expect(controls.collect).toHaveBeenCalledWith({ includeNetworkAddresses: !redact });
    expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

test("slow App keeps the main action stable and offers page-only separately, without accepting the retired response", async () => {
  const { root, container } = mountReactDOM(), download = downloader();let reply!: (response: Response) => void;
  const fetch = vi.fn((_url: string, _request: RequestInit) => new Promise<Response>(resolve => { reply = resolve; }));vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await act(() => root.render(createElement<NonNullable<ComponentProps<typeof DiagnosticsButton>>>(DiagnosticsButton, { launcher: true })));
    await act(() => { control("debug.export").onClick?.({} as never); });
    expect(controls.option.mock.lastCall?.[0].checked).toBe(true);
    await act(() => { controls.option.mock.lastCall![0].onChange(false); });
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    await act(() => { vi.advanceTimersByTime(LONG_WAIT_MS); });
    expect(control("debug.exportAction").disabled).toBe(true);expect(control("debug.pageOnly").disabled).toBeFalsy();
    await act(() => { control("debug.pageOnly").onClick?.({} as never); });
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "skipped" }, partial: true, includeNetworkAddresses: true });
    expect(container.textContent).toContain(say("debug.appSkipped"));
    controls.notice.mockClear();await act(() => reply(new Response("retired archive")));
    expect(controls.notice).not.toHaveBeenCalled();expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});
