import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { HTMLVideoMedia, createResourceWatchMedia, waitForWatchMedia, type WatchMediaEvent } from "../src/client/channel/watch-media";
import { openWatchResource } from "../src/client/channel/watch-resource";
import { RANGE_BYTES, READ_WINDOW } from "../src/shared/core-limits";

const rootId = "11111111-1111-4111-8111-111111111111";
const leaseId = "22222222-2222-4222-8222-222222222222";

function pendingRegistration() {
  let resolve!: (value: unknown) => void, reject!: (error: Error) => void;
  const registration = new Promise((yes, no) => { resolve = yes; reject = no; });
  const serviceWorker = Object.assign(new EventTarget(), {
    controller: null as null | { scriptURL: string }, register: vi.fn(() => registration),
  });
  const add = vi.spyOn(serviceWorker, "addEventListener"), remove = vi.spyOn(serviceWorker, "removeEventListener");
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("location", { origin: "https://owned.test" });
  vi.stubGlobal("isSecureContext", true);
  return { serviceWorker, resolve, reject, add, remove };
}

test("a range retry keeps the last failure until it delivers bytes or fails itself", async () => {
  const { serviceWorker, resolve } = pendingRegistration(), lifetime = new AbortController();
  serviceWorker.controller = { scriptURL: "https://owned.test/watch-media-worker.js" };
  resolve({});
  const success = { bytes: Uint8Array.of(1), mimeType: "video/webm", totalSize: 1, eof: true };
  let reject!: (error: Error) => void;
  const late = new Promise<never>((_, fail) => { reject = fail; });
  const read = vi.fn().mockRejectedValueOnce(new Error("watch_media_timeout")).mockResolvedValueOnce(success)
    .mockReturnValueOnce(late).mockResolvedValueOnce(success).mockRejectedValueOnce(new Error("watch_media_changed"));
  try {
    const lease = await openWatchResource(rootId, read, "player", lifetime.signal);
    const open = (current = lease) => {
      const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: undefined as unknown as (event: object) => Promise<void> };
      serviceWorker.dispatchEvent(Object.assign(new Event("message"), { source: serviceWorker.controller, ports: [port],
        data: { type: "watch_resource_open", leaseId: current.url.split("/")[2], resourceId: rootId } }));
      let id = 0;
      return (type: string) => port.onmessage({ data: { type, id: ++id, offset: 0, length: 1 } });
    };
    await open()("read");
    expect(lease.failure).toBe("watch_media_timeout");
    const retry = open();
    await retry("stat");
    const pending = retry("read");
    await Promise.resolve();
    expect(lease.failure).toBe("watch_media_timeout");
    await retry("cancel");
    await open()("read");
    expect(lease.failure).toBeUndefined();
    reject(new Error("watch_source_changed")); await pending;
    expect(lease.failure).toBeUndefined();
    await open()("read");
    expect(lease.failure).toBe("watch_media_changed");
    const sibling = await openWatchResource(rootId, async () => success, "player", lifetime.signal);
    await open(sibling)("read");
    expect(sibling.failure).toBeUndefined();
    expect(lease.failure).toBe("watch_media_changed");
    lease.close();
    expect(lease.failure).toBeUndefined();
  } finally { lifetime.abort(); vi.unstubAllGlobals(); }
});

test.each(["resolve", "reject"] as const)("cancellation settles before register %s and late completion cannot acquire a reader", async late => {
  vi.useFakeTimers();
  const registration = pendingRegistration(), cancel = new AbortController(), read = vi.fn(), outcome = vi.fn();
  try {
    const pending = openWatchResource(rootId, read, "player", cancel.signal).then(value => outcome(value), error => outcome(error));
    await vi.advanceTimersByTimeAsync(30000);
    expect(outcome).not.toHaveBeenCalled();
    cancel.abort(); await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toHaveBeenCalledOnce();
    expect(outcome.mock.calls[0][0].name).toBe("AbortError");
    expect(registration.remove).toHaveBeenCalledWith("controllerchange", expect.any(Function));
    if (late === "resolve") registration.resolve({});
    else registration.reject(new Error("owned late network error"));
    await pending; await vi.advanceTimersByTimeAsync(20000);
    expect(read).not.toHaveBeenCalled();
    expect(registration.add.mock.calls.some(([type]) => type === "message")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally { cancel.abort(); registration.resolve({}); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

test("registration failure rejects and successful registration waits for its matching controller", async () => {
  const cancel = new AbortController();
  try {
    const failed = pendingRegistration();
    const bad = openWatchResource(rootId, vi.fn(), "player", cancel.signal);
    const rejected = expect(bad).rejects.toThrow("watch_peer_unavailable");
    failed.reject(new Error("script unavailable")); await rejected;
    const registration = pendingRegistration();
    const opening = openWatchResource(rootId, vi.fn(), "player", cancel.signal);
    let resolved = false; void opening.then(() => { resolved = true; });
    registration.resolve({}); await Promise.resolve();
    registration.serviceWorker.controller = { scriptURL: "https://owned.test/unrelated.js" };
    registration.serviceWorker.dispatchEvent(new Event("controllerchange"));
    await Promise.resolve(); expect(resolved).toBe(false);
    registration.serviceWorker.controller = { scriptURL: "https://owned.test/watch-media-worker.js" };
    registration.serviceWorker.dispatchEvent(new Event("controllerchange"));
    const lease = await opening; expect(lease.url).toContain(rootId);
    lease.close();
    expect(registration.remove).toHaveBeenCalledWith("controllerchange", expect.any(Function));
  } finally { cancel.abort(); vi.unstubAllGlobals(); }
});

function worker(holdReads = false, size = 100000, clientReady = Promise.resolve(), pageMessage?: (value: unknown, ports: MessagePort[]) => void, window = READ_WINDOW, chunkSize = RANGE_BYTES) {
  const listeners = new Map<string, (event: unknown) => void>();
  const reads: unknown[] = [];
  const opened = vi.fn();
  const replies: (() => void)[] = [];
  let cancelled = false;
  runInNewContext(readFileSync(new URL("../public/watch-media-worker.js", import.meta.url), "utf8"), {
    URL, Response, MessageChannel, ReadableStream, ArrayBuffer, Uint8Array, setTimeout, clearTimeout,
    self: { location: { origin: "https://piik.test" }, addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      clients: { get: async (id: string) => {
        await clientReady;
        return id === "owner-page" ? { url: "https://piik.test/", postMessage: (_value: unknown, ports: MessagePort[]) => {
        opened();
        if (pageMessage) { pageMessage(_value, ports); return; }
        const port = ports[0];
        port.onmessage = ({ data }) => {
          if (data.type === "stat") port.postMessage({ id: data.id, size, mimeType: "video/mp4", window, chunkSize });
          if (data.type === "read") {
            const effectiveLength = data.length === undefined ? chunkSize : Math.min(chunkSize, data.length);
            reads.push({ type: "read", offset: data.offset, length: effectiveLength });
            const reply = () => { const bytes = new Uint8Array(Math.max(0, Math.min(effectiveLength, size - data.offset))).fill(Math.floor(data.offset / chunkSize) + 1).buffer; port.postMessage({ id: data.id, bytes, size, mimeType: "video/mp4", window, chunkSize }, [bytes]); };
            if (holdReads) replies.push(reply); else reply();
          }
          if (data.type === "cancel") { cancelled = true; port.close(); }
        };
      } } : undefined; } } },
  });
  return { reads, replies, opened, cancelled: () => cancelled, fetch: (range?: string, method = "GET", clientId = "owner-page", path = `/__watch-media/${leaseId}/${rootId}`, destination: RequestDestination = "", signal?: AbortSignal) => {
    let response: Promise<Response> | undefined;
    const request = new Request(`https://piik.test${path}`, { method, headers: range ? { range } : {}, signal });
    Object.defineProperty(request, "destination", { value: destination });
    listeners.get("fetch")!({ clientId, request,
      respondWith: (value: Promise<Response>) => { response = value; } });
    return response;
  } };
}

describe("page-owned virtual media HTTP", () => {
  test.each([false, true])("a retired lease rejects a late worker open with another player=%s", async sibling => {
    const controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
    const serviceWorker = Object.assign(new EventTarget(), { controller, register: async () => {} });
    const add = vi.spyOn(serviceWorker, "addEventListener");
    vi.stubGlobal("navigator", { serviceWorker });
    vi.stubGlobal("location", { origin: "https://piik.test" });
    vi.stubGlobal("isSecureContext", true);
    const lifetime = new AbortController(), stale = vi.fn();
    const live = vi.fn(async () => ({ mimeType: "video/mp4", totalSize: 1, bytes: new Uint8Array([42]), eof: true }));
    let found!: () => void;
    const bridge = worker(false, 1, new Promise<void>(resolve => { found = resolve; }), (data, ports) => {
      serviceWorker.dispatchEvent(Object.assign(new Event("message"), { source: controller, data, ports }));
    });
    try {
      const old = await openWatchResource(rootId, stale, "player", lifetime.signal);
      const pending = bridge.fetch("bytes=0-0", "GET", "owner-page", old.url, "", lifetime.signal)!;
      old.close();
      const other = sibling && await openWatchResource(rootId, live, "player", lifetime.signal);
      found();
      let status: number | undefined;
      void pending.then(response => { status = response.status; });
      await vi.waitFor(() => expect(status).toBe(410));
      expect(stale).not.toHaveBeenCalled();
      expect(live).not.toHaveBeenCalled();
      if (other) {
        const response = await bridge.fetch("bytes=0-0", "GET", "owner-page", other.url)!;
        expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([42]);
      }
      expect(add.mock.calls.filter(([name]) => name === "message")).toHaveLength(1);
    } finally { lifetime.abort(); vi.unstubAllGlobals(); }
  });
  test.each(["complete", "close"] as const)("both bridges retain a route-waiting read beyond 25 seconds until its owner says %s", async ending => {
    vi.useFakeTimers();
    const controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
    const serviceWorker = Object.assign(new EventTarget(), { controller, register: async () => {} });
    vi.stubGlobal("navigator", { serviceWorker });
    vi.stubGlobal("location", { origin: "https://piik.test" });
    vi.stubGlobal("isSecureContext", true);
    const lifetime = new AbortController();
    let firstRange: number[] = [];
    let release!: () => void, readerSignal!: AbortSignal, first = true;
    const lease = await openWatchResource(rootId, async (_id, offset, length, signal) => {
      if (first) {
        first = false; readerSignal = signal; firstRange = [offset, length];
        await new Promise<void>((resolve, reject) => {
          release = resolve;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return { mimeType: "video/mp4", totalSize: 4, bytes: new Uint8Array([11, 22, 33, 44].slice(offset, offset + length)), eof: offset + length >= 4 };
    }, "player", lifetime.signal);
    const w = worker(false, 4, Promise.resolve(), (data, ports) => {
      serviceWorker.dispatchEvent(Object.assign(new Event("message"), { source: controller, data, ports }));
    });
    try {
      const pending = w.fetch("bytes=1-2", "GET", "owner-page", lease.url)!;
      let settled = false; void pending.then(() => { settled = true; });
      await vi.waitFor(() => expect(readerSignal).toBeDefined());
      expect(firstRange).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(25000);
      expect(settled).toBe(false); expect(readerSignal.aborted).toBe(false);
      if (ending === "complete") {
        release();
        const response = await pending;
        expect(response.status).toBe(206);
        expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([22, 33]);
      } else {
        lease.close();
        expect(readerSignal.aborted).toBe(true);
        expect((await pending).status).toBe(410);
      }
    } finally { lease.close(); lifetime.abort(); vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  test("a closed page lease cannot deliver its unread prefix to a late consumer", async () => {
    const controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
    const serviceWorker = Object.assign(new EventTarget(), { controller, register: async () => {} });
    vi.stubGlobal("navigator", { serviceWorker });
    vi.stubGlobal("location", { origin: "https://piik.test" });
    vi.stubGlobal("isSecureContext", true);
    const lifetime = new AbortController();
    const read = vi.fn(async () => ({ mimeType: "video/mp4", totalSize: 1, bytes: new Uint8Array([42]), eof: true }));
    // Wait for the worker to receive retirement, independent of sibling fetch scheduling.
    const retired = vi.fn();
    vi.stubGlobal("MessageChannel", class extends MessageChannel {
      constructor() {
        super();
        this.port1.addEventListener("message", ({ data }) => { if (data.error) retired(); });
      }
    });
    const w = worker(false, 1, Promise.resolve(), (data, ports) => {
      serviceWorker.dispatchEvent(Object.assign(new Event("message"), { source: controller, data, ports }));
    });
    try {
      const old = await openWatchResource(rootId, read, "player", lifetime.signal);
      const other = await openWatchResource(rootId, read, "player", lifetime.signal);
      const response = await w.fetch(undefined, "GET", "owner-page", old.url)!;
      old.close();
      await vi.waitFor(() => expect(retired).toHaveBeenCalledOnce());
      const sibling = await w.fetch(undefined, "GET", "owner-page", other.url)!;
      expect([...new Uint8Array(await sibling.arrayBuffer())]).toEqual([42]);
      await expect(response.body!.getReader().read()).rejects.toThrow("watch_media_failed");
      expect(read).toHaveBeenCalledTimes(2);
    } finally { lifetime.abort(); vi.unstubAllGlobals(); }
  });
  test("an aborted suffix cannot enqueue an empty chunk or begin a read", async () => {
    const w = worker(), lifetime = new AbortController();
    const response = await w.fetch("bytes=-4", "GET", "owner-page", undefined, "", lifetime.signal)!;
    lifetime.abort();
    await expect(response.body!.getReader().read()).rejects.toThrow("watch_media_failed");
    expect(w.reads).toEqual([]);
  });
  test("a range body rejects a changed resource size before delivering its bytes", async () => {
    const controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
    const serviceWorker = Object.assign(new EventTarget(), { controller, register: async () => {} });
    vi.stubGlobal("navigator", { serviceWorker });
    vi.stubGlobal("location", { origin: "https://piik.test" });
    vi.stubGlobal("isSecureContext", true);
    const lifetime = new AbortController();
    try {
      let size = 100000;
      const lease = await openWatchResource(rootId, async (_id, _offset, length) => ({
        mimeType: "video/mp4", totalSize: size, bytes: new Uint8Array(length), eof: false,
      }), "player", lifetime.signal);
      const w = worker(false, size, Promise.resolve(), (data, ports) => {
        serviceWorker.dispatchEvent(Object.assign(new Event("message"), { source: controller, data, ports }));
      });
      const response = await w.fetch("bytes=5-99999", "GET", "owner-page", lease.url)!;
      expect(response.headers.get("content-range")).toBe("bytes 5-99999/100000");
      size++;
      await expect(response.arrayBuffer()).rejects.toThrow();
    } finally { lifetime.abort(); vi.unstubAllGlobals(); }
  });
  test("cancelling during client lookup does not open a late page request", async () => {
    let found!: () => void;
    const clientReady = new Promise<void>(resolve => { found = resolve; });
    const lifetime = new AbortController(), w = worker(false, 100000, clientReady);
    const pending = w.fetch(undefined, "HEAD", "owner-page", undefined, "", lifetime.signal)!;
    lifetime.abort(); found();
    expect((await pending).status).toBe(410);
    expect(w.opened).not.toHaveBeenCalled();
    expect(w.reads).toEqual([]);
  });
  test("normal, bounded and suffix ranges use proper HTTP headers and bounded windows", async () => {
    const w = worker();
    const response = await w.fetch("bytes=123-99999", "GET", "owner-page", `/__watch-media/${leaseId}/${rootId}`, "video")!;
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 123-99999/100000");
    expect((await response.arrayBuffer()).byteLength).toBe(99877);
    expect(w.reads).toEqual([{ type: "read", offset: 123, length: 65536 }, { type: "read", offset: 65659, length: 34341 }]);
    const suffix = await w.fetch("bytes=-2")!;
    expect(suffix.headers.get("content-range")).toBe("bytes 99998-99999/100000");
    expect((await suffix.arrayBuffer()).byteLength).toBe(2);
    const full = await w.fetch()!;
    expect(full.status).toBe(200); expect((await full.arrayBuffer()).byteLength).toBe(100000);
  });
  test("HEAD does not read media; invalid ranges, foreign clients and unrelated paths fail at their boundary", async () => {
    const w = worker();
    const head = await w.fetch("bytes=10-20", "HEAD")!;
    expect(head.status).toBe(200); expect(head.headers.get("content-length")).toBe("100000");
    expect(w.reads).toEqual([]);
    for (const range of ["bytes=100000-", "bytes=9-3", "bytes=-0", "bytes=0-1,3-4"]) expect((await w.fetch(range)!).status).toBe(416);
    expect((await w.fetch(undefined, "GET", "other-page")!).status).toBe(403);
    expect((await w.fetch(undefined, "GET", "owner-page", `/__watch-media/${leaseId}/${rootId}`, "document")!).status).toBe(403);
    expect(w.fetch(undefined, "GET", "owner-page", "/channel/rooms")).toBeUndefined();
  });
  test.each([4, 2])("the worker keeps the %s reads it is told and stream cancel prefetches none beyond them", async window => {
    const w = worker(false, 6 * 65536, undefined, undefined, window), response = await w.fetch()!, reader = response.body!.getReader();
    expect(w.reads).toEqual([{ type: "read", offset: 0, length: 65536 }]);
    await reader.read(); await reader.cancel();
    await vi.waitFor(() => expect(w.cancelled()).toBe(true));
    expect(w.reads).toEqual(Array.from({ length: window }, (_, index) => ({ type: "read", offset: index * 65536, length: 65536 })));
  });
  test("adjacent reads overlap but out-of-order replies preserve byte order", async () => {
    const w = worker(true, 4 * 65536), pending = w.fetch()!;
    await vi.waitFor(() => expect(w.replies).toHaveLength(1));
    w.replies[0]();
    const reader = (await pending).body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array(65536).fill(1));
    await vi.waitFor(() => expect(w.replies).toHaveLength(4));
    for (const index of [3, 1, 2]) w.replies[index]();
    for (const value of [2, 3, 4]) expect((await reader.read()).value).toEqual(new Uint8Array(65536).fill(value));
    expect((await reader.read()).done).toBe(true);
  });
  test("initial GET adopts the page-reported chunkSize in one round trip and honors shorter explicit ranges", async () => {
    const customChunk = 16384;
    const w = worker(false, 40000, Promise.resolve(), undefined, READ_WINDOW, customChunk);
    const full = await w.fetch()!;
    expect(full.status).toBe(200);
    expect((await full.arrayBuffer()).byteLength).toBe(40000);
    expect(w.reads).toEqual([
      { type: "read", offset: 0, length: customChunk },
      { type: "read", offset: customChunk, length: customChunk },
      { type: "read", offset: customChunk * 2, length: 40000 - customChunk * 2 },
    ]);

    const controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
    const serviceWorker = Object.assign(new EventTarget(), { controller, register: async () => {} });
    vi.stubGlobal("navigator", { serviceWorker });
    vi.stubGlobal("location", { origin: "https://piik.test" });
    vi.stubGlobal("isSecureContext", true);
    const lifetime = new AbortController();
    const pageReads: [number, number][] = [];
    try {
      const lease = await openWatchResource(rootId, async (_id, offset, length) => {
        pageReads.push([offset, length]);
        const size = RANGE_BYTES + 50;
        const count = Math.max(0, Math.min(length, size - offset));
        return { mimeType: "video/mp4", totalSize: size, bytes: new Uint8Array(count), eof: offset + count >= size };
      }, "player", lifetime.signal);
      const bridge = worker(false, RANGE_BYTES + 50, Promise.resolve(), (data, ports) => {
        serviceWorker.dispatchEvent(Object.assign(new Event("message"), { source: controller, data, ports }));
      });
      const short = await bridge.fetch("bytes=10-25", "GET", "owner-page", lease.url)!;
      expect(short.status).toBe(206);
      expect((await short.arrayBuffer()).byteLength).toBe(16);
      const openEnded = await bridge.fetch(undefined, "GET", "owner-page", lease.url)!;
      expect(openEnded.status).toBe(200);
      expect((await openEnded.arrayBuffer()).byteLength).toBe(RANGE_BYTES + 50);
      expect(pageReads).toEqual([[10, 16], [0, RANGE_BYTES], [RANGE_BYTES, 50]]);
    } finally { lifetime.abort(); vi.unstubAllGlobals(); }
  });
});

test.each(["progress", "stalled", "cancel"] as const)("ordered media reads give each fetch's head its own deadline (%s)", async scenario => {
  vi.useFakeTimers();
  const controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
  const worker = Object.assign(new EventTarget(), { controller, register: async () => {} });
  vi.stubGlobal("navigator", { serviceWorker: worker });
  vi.stubGlobal("location", { origin: "https://piik.test" });
  vi.stubGlobal("isSecureContext", true);
  const window = READ_WINDOW;
  const reads = new Map<number, { signal: AbortSignal; finish(): void }>();
  const lease = await openWatchResource(rootId, async (_id, offset, _length, signal) => {
    await new Promise<void>((resolve, reject) => {
      reads.set(offset, { signal, finish: resolve });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return { bytes: Uint8Array.of(offset), mimeType: "video/webm", totalSize: window + 1, eof: offset === window };
  }, "reader", new AbortController().signal);
  const open = () => {
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: undefined as unknown as (event: object) => void };
    worker.dispatchEvent(Object.assign(new Event("message"), {
      source: controller, ports: [port], data: { type: "watch_resource_open", leaseId: lease.url.split("/")[2], resourceId: rootId },
    }));
    return port;
  };
  const first = open(), second = open();
  try {
    for (let offset = 0; offset < window; offset++) first.onmessage({ data: { id: offset + 1, type: "read", offset, length: 1 } });
    second.onmessage({ data: { id: 1, type: "read", offset: window, length: 1 } });
    await vi.advanceTimersByTimeAsync(4000);
    expect(reads.size).toBe(window);
    // The other fetch only gets a slot now. A reply behind the head must not buy extra time.
    reads.get(scenario === "stalled" ? 1 : 0)!.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.has(window)).toBe(true);
    if (scenario === "cancel") first.onmessage({ data: { type: "cancel" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.close).toHaveBeenCalledTimes(scenario === "progress" ? 0 : 1);
    expect(reads.get(window)!.signal.aborted).toBe(false);
    if (scenario === "progress") {
      await vi.advanceTimersByTimeAsync(3000);
      reads.get(1)!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(first.postMessage).toHaveBeenCalledTimes(2);
    }
    await vi.advanceTimersByTimeAsync(scenario === "progress" ? 1000 : 4000);
    expect(second.close).toHaveBeenCalledOnce();
    expect(reads.get(window)!.signal.aborted).toBe(true);
    if (scenario === "progress") expect(first.close).not.toHaveBeenCalled();
  } finally {
    lease.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers(); vi.unstubAllGlobals();
  }
});

test("fetches share one read window: reads beyond it and a fifth fetch wait, and cancel releases them without retiring another fetch", async () => {
  const controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
  const worker = Object.assign(new EventTarget(), { controller, register: async () => {} });
  vi.stubGlobal("navigator", { serviceWorker: worker });
  vi.stubGlobal("location", { origin: "https://piik.test" });
  vi.stubGlobal("isSecureContext", true);
  const signals: AbortSignal[] = [], offsets: number[] = [], ports: MessagePort[] = [];
  const lifetime = new AbortController();
  const lease = await openWatchResource(rootId, async (_id, offset, _length, signal) => {
    signals.push(signal); offsets.push(offset);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, "player", lifetime.signal);
  try {
    const window = READ_WINDOW, first = Array.from({ length: window + 1 }, (_, index) => index);
    // The first fetch asks for one read beyond the window; four more fetches ask for one read each.
    for (let fetch = 0; fetch < 5; fetch++) {
      const { port1, port2 } = new MessageChannel(); ports.push(port2);
      const event = new Event("message");
      Object.assign(event, { source: controller, ports: [port1], data: { type: "watch_resource_open", leaseId: lease.url.split("/")[2], resourceId: rootId } });
      worker.dispatchEvent(event);
      const reads = fetch === 0 ? first : [window + fetch];
      reads.forEach((offset, index) => port2.postMessage({ id: index + 1, type: "read", offset, length: 1 }));
      if (fetch === 0) await vi.waitFor(() => expect(signals).toHaveLength(window));
    }
    // Reads beyond the window wait instead of being refused while the first fetch owns it.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(offsets).toEqual(first.slice(0, window));
    ports[0].postMessage({ type: "cancel" });
    await vi.waitFor(() => expect(offsets).toHaveLength(window + 4));
    expect(offsets.slice(window)).toEqual([window + 1, window + 2, window + 3, window + 4]);
    expect(signals.map(signal => signal.aborted)).toEqual([...Array(window).fill(true), false, false, false, false]);
    lease.close();
    expect(signals.every(signal => signal.aborted)).toBe(true);
  } finally { lifetime.abort(); for (const port of ports) port.close(); vi.unstubAllGlobals(); }
});

test("closing during bounded direct format detection cancels I/O and cannot attach a late source", async () => {
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, playsInline: false, preload: "", src: "", pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn() });
  let signal: AbortSignal | undefined;
  let finish!: (value: Response) => void;
  vi.stubGlobal("document", { createElement: () => video });
  vi.stubGlobal("fetch", vi.fn((_url, options) => { signal = options.signal; return new Promise<Response>(resolve => { finish = resolve; }); }));
  try {
    const media = new HTMLVideoMedia("https://media.test/no-extension");
    media.close(); expect(signal?.aborted).toBe(true);
    finish(new Response("#EXTM3U\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } }));
    await Promise.resolve(); await Promise.resolve();
    expect(video.src).toBe("");
  } finally { vi.unstubAllGlobals(); }
});

test("a server ignoring the direct sniff range is canceled after the bounded header", async () => {
  let cancelled = false;
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, readyState: 2, buffered: { length: 0 }, src: "", pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn() });
  vi.stubGlobal("document", { createElement: () => video });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(65536)); }, cancel() { cancelled = true; },
  }))));
  const media = new HTMLVideoMedia("https://media.test/ordinary");
  try {
    await media.read(); expect(cancelled).toBe(true); expect(video.src).toBe("https://media.test/ordinary");
  } finally { media.close(); vi.unstubAllGlobals(); }
});

test("closing while service-worker registration is pending leaves no reader lease", async () => {
  let registered!: () => void;
  const read = vi.fn();
  const serviceWorker = Object.assign(new EventTarget(), { register: () => new Promise<void>(resolve => { registered = resolve; }) });
  const listener = vi.spyOn(serviceWorker, "addEventListener"), removeListener = vi.spyOn(serviceWorker, "removeEventListener");
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, src: "", pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn() });
  vi.stubGlobal("document", { createElement: () => video }); vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { serviceWorker });
  try {
    const media = createResourceWatchMedia({ resourceId: rootId, format: "file" }, read);
    media.close(); registered(); await Promise.resolve(); await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
    expect(listener.mock.calls.some(([type]) => type === "message")).toBe(false);
    expect(removeListener).toHaveBeenCalledWith("controllerchange", expect.any(Function));
    expect(video.src).toBe("");
  } finally { vi.unstubAllGlobals(); }
});

test("a pending progressive file probe stays live through a long route wait until readiness is cancelled", async () => {
  vi.useFakeTimers();
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, src: "", readyState: 0, buffered: { length: 0 },
    pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn() });
  vi.stubGlobal("document", { createElement: () => video });
  vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
  let readerSignal!: AbortSignal;
  const reader = vi.fn((_resource, _offset, _length, signal: AbortSignal) => {
    readerSignal = signal;
    return new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const media = createResourceWatchMedia({ resourceId: rootId, format: "file" }, reader);
  const closeEvent = vi.fn(); video.addEventListener("closed", closeEvent);
  const cancel = new AbortController();
  try {
    const ready = media.ready(cancel.signal);
    const rejected = expect(ready).rejects.toMatchObject({ name: "AbortError" });
    void rejected.catch(() => {});
    await vi.advanceTimersByTimeAsync(0); expect(reader).toHaveBeenCalledTimes(1);
    let settled = false; void ready.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(30000); expect(settled).toBe(false); expect(readerSignal.aborted).toBe(false);
    expect(reader).toHaveBeenCalledTimes(1);
    cancel.abort();
    await rejected;
    expect(readerSignal.aborted).toBe(true);
    expect(video.removeAttribute).toHaveBeenCalledWith("src");
    expect(closeEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20000); expect(reader).toHaveBeenCalledTimes(1);
  } finally { media.close(); vi.unstubAllGlobals(); vi.useRealTimers(); }
  expect(video.remove).toHaveBeenCalled();
});

test.each(["ready", "error"] as const)("readiness follows actual %s after prolonged loading instead of a generic deadline", async outcome => {
  vi.useFakeTimers();
  let loaded!: () => void;
  let changed!: (event: WatchMediaEvent) => void, readyState = 0;
  const setup = new Promise<void>(resolve => { loaded = resolve; });
  const media = { read: vi.fn(async () => ({ position: 0, paused: true, rate: 1, duration: null,
    readyState, buffered: null, ended: false })), listen: vi.fn((listener: (event: WatchMediaEvent) => void) => { changed = listener; return vi.fn(); }) };
  const cancel = new AbortController();
  try {
    const ready = waitForWatchMedia(media, cancel.signal, setup);
    let settled = false; void ready.then(() => { settled = true; }, () => { settled = true; });
    void ready.catch(() => {});
    await vi.advanceTimersByTimeAsync(30000); expect(settled).toBe(false); expect(media.read).not.toHaveBeenCalled();
    loaded(); await vi.advanceTimersByTimeAsync(30000); expect(settled).toBe(false);
    if (outcome === "ready") { readyState = 2; changed("loadeddata"); await expect(ready).resolves.toBeUndefined(); }
    else { changed("error"); await expect(ready).rejects.toThrow("watch_media_failed"); }
    expect(vi.getTimerCount()).toBe(0);
  } finally { cancel.abort(); vi.useRealTimers(); }
});

test("cancelled setup cannot arm a decoder deadline when it resolves late", async () => {
  vi.useFakeTimers();
  let loaded!: () => void;
  const setup = new Promise<void>(resolve => { loaded = resolve; });
  const media = { read: vi.fn(), listen: vi.fn(() => vi.fn()) }, cancel = new AbortController();
  try {
    const ready = waitForWatchMedia(media, cancel.signal, setup);
    const failed = expect(ready).rejects.toMatchObject({ name: "AbortError" });
    cancel.abort(); await failed; loaded(); await vi.advanceTimersByTimeAsync(30000);
    expect(media.read).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
