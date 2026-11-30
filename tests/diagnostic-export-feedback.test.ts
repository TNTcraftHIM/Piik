import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { DiagnosticsButton } from "../src/client/components/living/Header";
import { Btn } from "../src/client/components/living/primitives";
import * as files from "../src/client/lib/download";
import { say } from "../src/client/ui/copy";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";

const controls = vi.hoisted(() => ({ button: vi.fn(), notice: vi.fn() }));
vi.mock("../src/client/components/living/primitives", () => ({
  Btn: (props: unknown) => { controls.button(props); return null; },
  Pill: (props: unknown) => { controls.notice(props); return null; },
}));
vi.mock("../src/client/components/living/Tooltip", () => ({
  Tooltip: ({ children }: { children: unknown }) => children,
}));

function fixture() {
  const view = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
  const ownerDocument = Object.assign(new EventTarget(), { nodeType: 9, defaultView: view });
  vi.stubGlobal("window", Object.assign(view, { document: ownerDocument }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument }) as unknown as HTMLElement);
  const download = vi.spyOn(files, "downloadBlob").mockImplementation((_blob, _name, options) => options?.outcome?.("dispatched"));
  controls.button.mockClear();
  controls.notice.mockClear();
  return { root, download };
}

test("keeps the page download result when the App reports success after the user switches exports", async () => {
  const { root, download } = fixture();
  let completeApp!: (response: Response) => void;
  const fetch = vi.fn((_url: string, _request: RequestInit) => new Promise<Response>(resolve => { completeApp = resolve; }));
  vi.stubGlobal("fetch", fetch);
  const button = () => controls.button.mock.lastCall![0] as ComponentProps<typeof Btn>;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await act(() => root.render(createElement<NonNullable<ComponentProps<typeof DiagnosticsButton>>>(DiagnosticsButton, { appPort: 39721 })));
    await act(() => { button().onClick?.({} as never); });
    expect(button().disabled).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:39721/diagnostics/export");
    expect(request).not.toHaveProperty("targetAddressSpace");
    await act(() => { vi.advanceTimersByTime(LONG_WAIT_MS); });
    expect(button().cap).toBe("debug.pageOnly");
    expect(request.signal?.aborted).toBe(false);
    await act(() => { button().onClick?.({} as never); });
    expect(request.signal?.aborted).toBe(true);
    expect(download).toHaveBeenCalledOnce();
    const report = JSON.parse(await download.mock.calls[0][0].text());
    expect(Object.entries(report)[0]).toEqual(["app", "missing"]);
    expect(controls.notice).toHaveBeenCalledWith(expect.objectContaining({ label: say("channel.attachment.downloadSent") }));
    controls.notice.mockClear();
    await act(() => completeApp(new Response(null, { status: 204 })));
    expect(controls.notice).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    download.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("shows a confirmed App save failure and waits for an explicit page-only download", async () => {
  const { root, download } = fixture();
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  async function click(cap: string) {
    const control = controls.button.mock.calls.findLast(([props]) => props.cap === cap)?.[0] as ComponentProps<typeof Btn> | undefined;
    expect(control).toBeDefined();
    expect(control!.disabled).toBeFalsy();
    controls.button.mockClear();
    await act(() => { control!.onClick?.({} as never); });
  }
  try {
    await act(() => root.render(createElement<NonNullable<ComponentProps<typeof DiagnosticsButton>>>(DiagnosticsButton, { appPort: 39721 })));
    await click("debug.export");
    expect(controls.notice).toHaveBeenCalledWith(expect.objectContaining({ label: say("debug.exportFailed") }));
    expect(download).not.toHaveBeenCalled();

    await click("common.retry");
    expect(controls.notice).toHaveBeenCalledWith(expect.objectContaining({ label: say("debug.appSaved") }));
    expect(download).not.toHaveBeenCalled();

    await click("debug.export");
    await click("debug.pageOnly");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(download).toHaveBeenCalledOnce();
    const [blob, filename] = download.mock.calls[0];
    expect(filename).toMatch(/^piik-browser-.*\.json$/);
    expect(JSON.parse(await blob.text()).app).toBe("missing");
    expect(controls.notice).toHaveBeenCalledWith(expect.objectContaining({ label: say("debug.appMissing") }));
  } finally {
    await act(() => root.unmount());
    download.mockRestore();
    vi.unstubAllGlobals();
  }
});

test("downloads the page report when no App is selected", async () => {
  const { root, download } = fixture();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  try {
    await act(() => root.render(createElement(DiagnosticsButton, {})));
    const button = controls.button.mock.lastCall![0] as ComponentProps<typeof Btn>;
    await act(() => { button.onClick?.({} as never); });
    expect(fetch).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledOnce();
    const [blob, filename] = download.mock.calls[0];
    expect(filename).toMatch(/^piik-browser-.*\.json$/);
    expect(JSON.parse(await blob.text())).not.toHaveProperty("app");
    expect(controls.notice).toHaveBeenCalledWith(expect.objectContaining({ label: say("channel.attachment.downloadSent") }));
  } finally {
    await act(() => root.unmount());
    download.mockRestore();
    vi.unstubAllGlobals();
  }
});
