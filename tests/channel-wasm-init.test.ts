import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { initializeRuntime } from "../crates/browser/src/room-host";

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
    expect(fetch).toHaveBeenCalledOnce();
  } finally { fetch.mockRestore(); }
});
