import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DiagnosticScope, ReportProblemButton } from "../src/client/components/living/ReportProblem";
import { Btn, SwitchItem } from "../src/client/components/living/primitives";
import * as files from "../src/client/lib/download";
import { downloadAppDiagnostic, exportDiagnostics } from "../src/client/lib/diagnostic-export";
import { formatSelfCheckSummary } from "../src/client/lib/feedback-issue";
import * as selfCheck from "../src/client/lib/self-check";
import { receiveLinkedDiagnostic } from "../src/client/lib/linked-diagnostic";
import { say } from "../src/client/ui/copy";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { mountReactDOM } from "./fixtures/react-dom";

const controls = vi.hoisted(() => ({ button: vi.fn(), notice: vi.fn(), toggle: vi.fn(), collect: vi.fn(), dialog: vi.fn() }));
vi.mock("../src/client/components/living/primitives", () => ({
  Btn: (props: ComponentProps<typeof Btn>) => { controls.button(props); return createElement("button", { id: props.id }); },
  Pill: (props: unknown) => { controls.notice(props); return null; },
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
  controls.button.mockClear(); controls.notice.mockClear(); controls.toggle.mockClear(); controls.collect.mockReset(); controls.dialog.mockClear();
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

test.each(["during collection", "after handoff"])("closing a linked App %s cancels without a page download", async when => {
  const download = downloader(), coverage = vi.fn(), outcome = vi.fn();
  vi.useFakeTimers();
  const peer = { postMessage: vi.fn(), close: vi.fn(), closed: false };
  const receive = messagingWindow(peer, "https://approved.example/room");
  if (when === "during collection") {
    controls.collect.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve("{}"), 600)));
  }
  const exporting = exportDiagnostics(39721, false, new AbortController().signal, outcome, coverage);
  receive("http://127.0.0.1:39721", peer, { type: "piik-diagnostic-ready" });
  await vi.advanceTimersByTimeAsync(0);
  peer.closed = true;
  await vi.advanceTimersByTimeAsync(1_000);
  await exporting;
  expect(outcome).toHaveBeenLastCalledWith("cancelled");
  expect(peer.postMessage).toHaveBeenCalledTimes(when === "during collection" ? 0 : 1);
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

const redaction = () => controls.toggle.mock.lastCall![0] as ComponentProps<typeof SwitchItem>;

test.each([true, false])("the report dialog hides addresses by default and honors redaction (%s)", async redact => {
  const { root, container } = mountReactDOM();
  const download = downloader();
  try {
    await act(() => root.render(createElement(ReportProblemButton)));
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

test("report steps move lost focus to the issue summary and back to export on dismissal", async () => {
  const { root, container } = mountReactDOM();
  downloader();
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation(tag => {
    const node = create(tag);
    return Object.assign(node, { focus() { Object.assign(document, { activeElement: node }); } });
  });
  Object.assign(document, { body: container });
  try {
    await act(() => root.render(createElement(ReportProblemButton)));
    expect(control("report.title").hasPopup).toBe("dialog");
    await act(() => { control("report.title").onClick?.(); });
    Object.assign(document, { activeElement: container });
    await act(() => { control("debug.exportAction").onClick?.(); });
    expect(document.activeElement?.getAttribute("aria-label")).toBe(say("report.summaryLabel"));
    Object.assign(document, { activeElement: container });
    await act(() => { controls.notice.mock.lastCall![0].onDismiss(); });
    expect(document.activeElement).toBe(document.getElementById(control("debug.exportAction").id!));
  } finally { await act(() => root.unmount()); }
});

test.each(["cancelled", "unconfirmed", "saved", "dispatched"] as const)(
  "the report dialog describes coverage only after delivery (%s)", async outcome => {
    const { root, container } = mountReactDOM();
    const delivered = outcome === "saved" || outcome === "dispatched";
    vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => options?.outcome?.(outcome));
    try {
      await act(() => root.render(createElement(ReportProblemButton)));
      await act(() => { control("report.title").onClick?.({} as never); });
      await act(() => { control("debug.exportAction").onClick?.({} as never); });
      expect(container.textContent?.includes(say("debug.pageOnlyNormal"))).toBe(delivered);
      if (outcome === "cancelled") {
        expect(controls.notice.mock.lastCall?.[0].label).toBe(say("channel.attachment.downloadCancelled"));
      }
    } finally { await act(() => root.unmount()); }
  },
);

test("slow App keeps the main action stable and offers page-only separately, without accepting the retired response", async () => {
  const { root, container } = mountReactDOM(), download = downloader();let reply!: (response: Response) => void;
  const fetch = vi.fn((_url: string, _request: RequestInit) => new Promise<Response>(resolve => { reply = resolve; }));vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await act(() => root.render(createElement(DiagnosticScope.Provider, { value: { launcher: true } }, createElement(ReportProblemButton))));
    await act(() => { control("report.title").onClick?.({} as never); });
    expect(redaction().checked).toBe(true);
    await act(() => { redaction().onChange(false); });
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

const checked: selfCheck.SelfCheckResult = {
  page: { secureContext: true, webAssembly: true, webrtc: true, online: true },
  channel: { connection: "connected", siteStatus: "reused-connected", guideTopic: null },
  app: { status: "not-connected", guideTopic: null },
  iceGathering: { stage: "browser-ice-gathering", configSource: "channel", configMode: "stun", outcome: "host-only-with-ice",
    observed: { host: true, srflx: false, prflx: false, relay: false, udp: true, tcp: false }, gatheringComplete: true, guideTopic: "strictNat" },
  suggestedTopics: ["strictNat"],
};
// The help beside a finding opens its guide the same way, so the issue link is the one that goes to GitHub.
const issueLink = (container: Element) => {
  const link = Array.from(container.getElementsByTagName("a")).find(anchor => anchor.getAttribute("href")?.startsWith("https://github.com/"))!;
  expect([link.getAttribute("target"), link.getAttribute("rel")]).toEqual(["_blank", "noopener noreferrer"]);
  return link.getAttribute("href")!;
};

test("the issue link carries the failure's category and a check only the person ran, whatever the export did", async () => {
  const { root, container } = mountReactDOM();
  const writeText = vi.fn(async (_text: string) => {});
  Object.assign(window, { navigator: { clipboard: { writeText } } });
  Object.assign(document, { defaultView: window });
  const download = downloader();
  const run = vi.spyOn(selfCheck, "runSelfCheck").mockResolvedValue(checked);
  const scope = { channelConnection: "connected" as const, iceServers: [] };
  try {
    await act(() => root.render(createElement(DiagnosticScope.Provider, { value: scope },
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
    expect(copied).toContain("Symptom: Video or screen share will not connect");
    expect(copied.endsWith("\n" + issueLink(container))).toBe(true);
  } finally { await act(() => root.unmount()); }
});

test("reopening a report keeps an active download but clears its result on the next visit", async () => {
  const { root, container } = mountReactDOM();
  let update!: (outcome: files.DownloadOutcome) => void;
  const download = vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => {
    update = options!.outcome!;
    update("started");
  });
  const open = () => act(() => { control("report.title").onClick?.({} as never); });
  const close = () => act(() => { controls.dialog.mock.lastCall![0].onClose(); });
  try {
    await act(() => root.render(createElement(ReportProblemButton)));
    await open();
    await act(() => { redaction().onChange(false); });
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    await close();
    await open();
    expect(control("debug.exportAction").busy).toBe(true);
    expect(redaction().checked).toBe(false);
    await act(() => update("saved"));
    expect(container.textContent).toContain(say("debug.pageOnlyNormal"));
    await close();
    await open();
    expect(container.textContent).not.toContain(say("debug.pageOnlyNormal"));
    expect(redaction().checked).toBe(true);
    expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

test("closing the report stops a check that is still running", async () => {
  const { root } = mountReactDOM();
  let signal: AbortSignal | undefined;
  vi.spyOn(selfCheck, "runSelfCheck").mockImplementation((_scope, given) => { signal = given; return new Promise(() => {}); });
  try {
    await act(() => root.render(createElement(DiagnosticScope.Provider, { value: { channelConnection: "closed" as const } },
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
    await act(() => root.render(createElement(DiagnosticScope.Provider, { value: { launcher: true, build } }, createElement(ReportProblemButton))));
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
