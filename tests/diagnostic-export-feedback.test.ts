import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DiagnosticsButton } from "../src/client/components/living/Header";
import { Btn } from "../src/client/components/living/primitives";
import * as files from "../src/client/lib/download";
import { exportDiagnostics } from "../src/client/lib/diagnostic-export";
import { say } from "../src/client/ui/copy";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { mountReactDOM } from "./fixtures/react-dom";

const controls = vi.hoisted(() => ({ button: vi.fn(), notice: vi.fn(), option: vi.fn(), collect: vi.fn() }));
vi.mock("../src/client/components/living/primitives", () => ({
  Btn: (props: unknown) => { controls.button(props); return null; },
  Pill: (props: unknown) => { controls.notice(props); return null; },
  SwitchItem: (props: unknown) => { controls.option(props); return null; },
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
  expect(url).toBe("/api/client-launcher/debug/export");
  expect(JSON.parse(request.body as string)).toMatchObject({ options: { includeNetworkAddresses }, page: { includeNetworkAddresses,
    events: [{ event: "retired-failure" }], state: [{ event: "live-state" }] } });
  expect(coverage).toHaveBeenCalledWith({ app: "included", partial: true });
  expect(download.mock.calls[0][1]).toMatch(/^piik-app-.*\.zip$/);
});

test("approved App export preserves the captured option and reports partial collection independently from saving", async () => {
  const download = downloader(), outcome = vi.fn(), coverage = vi.fn();
  const fetch = vi.fn(async () => new Response(null, { status: 204, headers: { "X-Piik-Diagnostic-Partial": "true" } })); vi.stubGlobal("fetch", fetch);
  const options = { includeNetworkAddresses: true };
  const exporting = exportDiagnostics(39721, false, new AbortController().signal, outcome, coverage, false, options);
  options.includeNetworkAddresses = false;
  await exporting;
  const [url, request] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("http://127.0.0.1:39721/diagnostics/export");
  expect(JSON.parse(request.body as string)).toMatchObject({ page: { includeNetworkAddresses: true }, options: { includeNetworkAddresses: true } });
  expect(download).not.toHaveBeenCalled();
  expect(coverage).toHaveBeenCalledWith({ app: "included", partial: true });
  expect(outcome).toHaveBeenLastCalledWith("app-saved");
});

test.each([false, true])("App failure still downloads the available page from launcher=%s", async launcher => {
  const download = downloader(), coverage = vi.fn();vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
  await exportDiagnostics(39721, launcher, new AbortController().signal, vi.fn(), coverage);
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
  await exportDiagnostics(39721, stage === "archive-body", new AbortController().signal, vi.fn(), coverage);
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

test("an App response cannot turn a cancelled export into a saved result", async () => {
  const download = downloader(), coverage = vi.fn(), outcome = vi.fn(), controller = new AbortController();
  let reply!: (response: Response) => void;vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { reply = resolve; })));
  const exporting = exportDiagnostics(39721, false, controller.signal, outcome, coverage);
  await vi.waitFor(() => expect(reply).toBeTypeOf("function"));controller.abort();reply(new Response(null, { status: 204 }));
  await expect(exporting).rejects.toMatchObject({ name: "AbortError" });
  expect(coverage).not.toHaveBeenCalled();expect(outcome).not.toHaveBeenCalledWith("app-saved");expect(download).not.toHaveBeenCalled();
});

test("the report dialog presents address consent before its explicit export action", async () => {
  const { root, container } = mountReactDOM();
  const download = downloader();
  try {
    await act(() => root.render(createElement<NonNullable<ComponentProps<typeof DiagnosticsButton>>>(DiagnosticsButton, {
      renderDialog: ({ body, action }) => createElement("dialog", { open: true }, body, action),
    })));
    expect(container.getElementsByTagName("dialog").length).toBe(1);
    expect(controls.option.mock.lastCall?.[0].checked).toBe(false);
    expect(controls.button.mock.calls.some(([props]) => props.popoverTarget)).toBe(false);
    expect(controls.collect).not.toHaveBeenCalled();
    await act(() => controls.option.mock.lastCall![0].onChange(true));
    await act(() => { control("debug.exportAction").onClick?.({} as never); });
    expect(controls.collect).toHaveBeenCalledWith({ includeNetworkAddresses: true });
    expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

test("slow App keeps the main action stable and offers page-only separately, without accepting the retired response", async () => {
  const { root, container } = mountReactDOM(), download = downloader();let reply!: (response: Response) => void;
  const fetch = vi.fn((_url: string, _request: RequestInit) => new Promise<Response>(resolve => { reply = resolve; }));vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await act(() => root.render(createElement<NonNullable<ComponentProps<typeof DiagnosticsButton>>>(DiagnosticsButton, { appPort: 39721 })));
    expect(controls.option.mock.lastCall?.[0].checked).toBe(false);
    await act(() => { controls.option.mock.lastCall![0].onChange(true); });
    await act(() => { control("debug.export").onClick?.({} as never); });
    await act(() => { vi.advanceTimersByTime(LONG_WAIT_MS); });
    expect(control("debug.export").disabled).toBe(true);expect(control("debug.pageOnly").disabled).toBeFalsy();
    await act(() => { control("debug.pageOnly").onClick?.({} as never); });
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(JSON.parse(await download.mock.calls[0][0].text())).toMatchObject({ app: { status: "skipped" }, partial: true, includeNetworkAddresses: true });
    expect(container.textContent).toContain(say("debug.appSkipped"));
    controls.notice.mockClear();await act(() => reply(new Response(null, { status: 204 })));
    expect(controls.notice).not.toHaveBeenCalled();expect(download).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});
