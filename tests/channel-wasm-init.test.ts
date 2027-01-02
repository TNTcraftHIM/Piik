import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { initializeRuntime } from "../crates/browser/src/room-host";

async function wasm(role: "browser" | "writer") {
  const bytes = await readFile(`crates/browser/pkg/piik_${role}_bg.wasm`);
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/wasm" } });
}

test("concurrent callers share each WASM download and can retry a failed download", async () => {
  const error = new TypeError("download interrupted");
  const bytes = await readFile("crates/browser/pkg/piik_browser_bg.wasm");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(error)
    .mockResolvedValueOnce(new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/wasm" } }));
  try {
    const first = initializeRuntime();
    expect(initializeRuntime()).toBe(first);
    await expect(first).rejects.toBe(error);
    const retry = initializeRuntime();
    expect(initializeRuntime()).toBe(retry);
    await retry;
    await expect(first).rejects.toBe(error);
    expect(initializeRuntime()).toBe(retry);
    expect(fetch).toHaveBeenCalledTimes(2);
    const { events } = JSON.parse(await exportBrowserDebug({ includeNetworkAddresses: true }));
    const attempts = events.filter((row: { event: string }) => row.event.startsWith("participant-runtime-"));
    expect(attempts).toHaveLength(2);
    expect(attempts[1].details).toEqual({ operationId: attempts[0].details.operationId, durationMs: expect.any(Number),
      outcome: "failed", restarts: 0, phase: "fetch-compile" });
  } finally { fetch.mockRestore(); }
});

test.each(["", "#launch=one-use"])("a stalled WASM download starts again on request beside the one join (%s)", async hash => {
  vi.resetModules();
  const { ChannelSession } = await import("../src/client/channel/session");
  const { initializeRuntime } = await import("../crates/browser/src/room-host");
  const bytes = await readFile("crates/browser/pkg/piik_browser_bg.wasm");
  const sockets: Array<{ onopen?: () => Promise<void> }> = [];
  const send = vi.fn();
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    readyState = 1;
    send = send;
    close() {}
    onopen?: () => Promise<void>;
    constructor() { sockets.push(this); }
  });
  vi.stubGlobal("location", new URL("https://channel.test/" + hash));
  vi.stubGlobal("history", { state: null });
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected_fetch")).mockImplementationOnce((input, options) =>
    new Promise((_, reject) => {
      const signal = input instanceof Request ? input.signal : options?.signal;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    })).mockResolvedValueOnce(new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/wasm" } }));
  const session = new ChannelSession();
  try {
    session.start();
    expect(sockets).toHaveLength(1);
    await sockets[0]!.onopen?.();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const shared = initializeRuntime();
    const retry = session.runtimeRetry()!;
    retry();
    retry();
    expect(initializeRuntime()).toBe(shared);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await shared;
    await vi.waitFor(() => expect(session.runtimeRetry()).toBeUndefined());
    expect(sockets).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
    const debug = await import("../src/client/lib/debug");
    const { events } = JSON.parse(await debug.exportBrowserDebug({ includeNetworkAddresses: true }));
    const completed = events.filter((row: { event: string }) => row.event === "participant-runtime-completed");
    expect(completed).toHaveLength(1);
    expect(completed[0].details).toEqual({ operationId: expect.any(Number), durationMs: expect.any(Number),
      outcome: "ready", restarts: 1, fetchAndCompileMs: expect.any(Number), initializeMs: expect.any(Number) });
    expect(JSON.stringify(completed)).not.toMatch(/one-use|channel\.test|piik_browser/);
    const join = JSON.parse(send.mock.calls[0]![0]);
    expect(join.type).toBe("join");
    if (hash) {
      expect(join.ownerKey).toBe("one-use");
      expect(session.canReplaceAttempt()).toBe(false);
      // A click from the stale loading screen must not replay the launch ticket.
      session.reconnect();
      expect(sockets).toHaveLength(1);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { session.close(); fetch.mockRestore(); vi.unstubAllGlobals(); }
});

test("a valid WASM module without the room API fails to load", async () => {
  vi.resetModules();
  const runtime = await import("../crates/browser/src/room-host");
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), { headers: { "Content-Type": "application/wasm" } }),
  );
  try {
    await expect(runtime.initializeRuntime()).rejects.toThrow("room_runtime_unavailable");
    fetch.mockResolvedValueOnce(await wasm("browser"));
    await runtime.initializeRuntime();
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { fetch.mockRestore(); }
});

test("the participant stays usable after a swapped or failed writer download and the writer retries in place", async () => {
  vi.resetModules();
  const runtime = await import("../crates/browser/src/room-host");
  const { writerDownload } = await import("../crates/browser/src/writer-download");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected_fetch"))
    .mockResolvedValueOnce(await wasm("browser")).mockResolvedValueOnce(await wasm("browser"))
    .mockRejectedValueOnce(new TypeError("download interrupted")).mockResolvedValueOnce(await wasm("writer"));
  try {
    const participant = runtime.initializeRuntime();
    await participant;
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0][0])).toContain("piik_browser_bg.wasm");
    const first = runtime.initializeWriter();
    expect(runtime.initializeWriter()).toBe(first);
    await expect(first).rejects.toThrow("room_writer_unavailable");
    expect(writerDownload()).toBeUndefined();
    await expect(runtime.initializeWriter()).rejects.toMatchObject({ message: "room_writer_unavailable", cause: new TypeError("download interrupted") });
    expect(runtime.initializeRuntime()).toBe(participant);
    const id = crypto.randomUUID();
    const policy = await runtime.createRoomPolicy({ id, name: "Test", icon: "couch", creatorId: crypto.randomUUID(), access: "public", hidden: false });
    expect(JSON.parse(policy).id).toBe(id);
    await runtime.initializeWriter();
    expect(writerDownload()).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [url] of fetch.mock.calls.slice(1)) expect(String(url)).toContain("piik_writer_bg.wasm");
    new runtime.AttachmentHash().free();
  } finally { fetch.mockRestore(); }
});

test("a manual retry replaces only the pending writer download, even with concurrent consumers", async () => {
  vi.resetModules();
  const runtime = await import("../crates/browser/src/room-host");
  const { writerDownload, observeWriterDownload } = await import("../crates/browser/src/writer-download");
  const events: boolean[] = [];
  const stop = observeWriterDownload(() => events.push(!!writerDownload()));
  const stalled = (_: unknown, options?: RequestInit) => new Promise<Response>((_, reject) =>
    options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true }));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected_fetch"))
    .mockImplementationOnce(stalled).mockResolvedValueOnce(await wasm("browser"))
    .mockImplementationOnce(stalled).mockResolvedValueOnce(await wasm("writer"));
  try {
    const writer = runtime.initializeWriter();
    const attempt = writerDownload()!;
    await runtime.initializeRuntime();
    runtime.retryRuntimeDownload();
    expect(writerDownload()).toBe(attempt);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
    attempt.retry();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    attempt.retry();
    expect(fetch.mock.calls[2][1]?.signal?.aborted).toBe(false);
    expect(runtime.initializeWriter()).toBe(writer);
    writerDownload()!.retry();
    await writer;
    expect(runtime.initializeWriter()).toBe(writer);
    expect(events).toEqual([true, false, true, false, true, false]);
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally { stop(); fetch.mockRestore(); }
});
