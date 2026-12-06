import { afterEach, expect, test, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); });

function browser() {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: new URL("https://fixture.invalid/"), setTimeout, clearTimeout }));
  vi.stubGlobal("document", { visibilityState: "hidden" });
  vi.stubGlobal("navigator", { userAgent: "fixture", language: "en", onLine: true,
    storage: { estimate: async () => ({ usage: 400, quota: 2000 }), persisted: async () => false } });
}

test("a background room restore failure reaches diagnostics and remains after its owner retires", async () => {
  browser(); vi.stubGlobal("indexedDB", {});
  const debug = await import("../src/client/lib/debug");
  const hosting = await import("../src/client/channel/hosting");
  const { BrowserHosting } = await import("../src/client/channel/browser-hosting");
  const room = { id: "background-room", creatorId: "self" };
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: {
    storedRoomIds: async () => [room.id], openExisting: async () => { throw new Error("unsupported_storage_version"); },
  } } as never);
  const failures = vi.fn();
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", hostingMode: "lightweight", rooms: [room] } }, self: { id: "self" } }) as never,
    socket: () => null, request: async () => {}, write: () => {}, report: () => {}, restoreChanged: () => {}, failures,
  });
  await owner.restore("session", () => true);
  expect(failures).toHaveBeenLastCalledWith(new Map([[room.id, "unsupported_version"]]));
  const report = JSON.parse(await debug.exportBrowserDebug());
  expect(report.state).toContainEqual(expect.objectContaining({ event: "browser-hosting", details: expect.objectContaining({
    unavailable: [{ roomId: room.id, reason: "unsupported_version" }],
  }) }));
  expect(report.state).toContainEqual(expect.objectContaining({ event: "browser-capacity", details: {
    scope: "origin", usageBytes: 400, quotaBytes: 2000, persisted: false,
  } }));
  expect(report.events).toContainEqual(expect.objectContaining({ event: "room-open-failed", details: expect.objectContaining({
    roomId: room.id, error: expect.objectContaining({ code: "unsupported_storage_version" }),
  }) }));
  owner.release();
  const retired = JSON.parse(await debug.exportBrowserDebug());
  expect(retired.state.some((entry: { event: string }) => entry.event === "browser-hosting")).toBe(false);
  expect(retired.events.some((entry: { event: string }) => entry.event === "room-open-failed")).toBe(true);
});

test("a room database open retains QuotaExceededError instead of losing it to the wire code", async () => {
  browser();
  const failure = new DOMException("Quota exceeded", "QuotaExceededError");
  vi.stubGlobal("indexedDB", { open: () => {
    const request = { error: failure, onerror: undefined as (() => void) | undefined };
    queueMicrotask(() => request.onerror?.()); return request;
  } });
  const { BrowserRoomHost } = await import("../prototype/channel-browser/src/room-host");
  const debug = await import("../src/client/lib/debug");
  await expect(BrowserRoomHost.storedRoomIds("PRIVATE-DATABASE-NAME")).rejects.toBe(failure);
  const report = JSON.parse(await debug.exportBrowserDebug());
  expect(report.events).toContainEqual(expect.objectContaining({ event: "room-database-open-completed", details: expect.objectContaining({
    outcome: "failed", error: expect.objectContaining({ name: "QuotaExceededError", code: 22 }),
  }) }));
  expect(JSON.stringify(report)).not.toContain("PRIVATE-DATABASE-NAME");
});

test("a pending file transaction exports its phase and keeps platform failure without receipt contents", async () => {
  browser();
  const failure = new DOMException("Quota exceeded", "QuotaExceededError");
  const transaction = { error: failure, onabort: undefined as (() => void) | undefined, objectStore: () => ({ put: vi.fn() }) };
  const database = { version: 2, transaction: () => transaction, close: vi.fn() };
  vi.stubGlobal("indexedDB", { open: () => {
    const request = { result: database, onsuccess: undefined as (() => void) | undefined };
    queueMicrotask(() => request.onsuccess?.()); return request;
  } });
  const { FileStore } = await import("../src/client/channel/file-store");
  const debug = await import("../src/client/lib/debug");
  const store = new FileStore({ domainId: "site", userId: "self" });
  const saved = store.saveReceipt({ key: { roomId: "room", messageSeq: 1, attachmentId: crypto.randomUUID() }, sha256: "PRIVATE-DIGEST", receipt: "PRIVATE-RECEIPT" }, () => true);
  const rejected = expect(saved).rejects.toBe(failure);
  await vi.waitFor(() => expect(transaction.onabort).toBeTypeOf("function"));
  const live = JSON.parse(await debug.exportBrowserDebug());
  expect(live.state).toContainEqual(expect.objectContaining({ event: "file-store-pending", details: expect.objectContaining({
    backend: "indexeddb", stores: "receipts", mode: "readwrite", phase: "transaction", schemaVersion: 2,
  }) }));
  transaction.onabort!(); await rejected;
  const retired = JSON.parse(await debug.exportBrowserDebug());
  expect(retired.state.some((entry: { event: string }) => entry.event === "file-store-pending")).toBe(false);
  expect(retired.events).toContainEqual(expect.objectContaining({ event: "file-store-completed", details: expect.objectContaining({
    outcome: "failed", phase: "transaction", error: expect.objectContaining({ name: "QuotaExceededError", code: 22 }),
  }) }));
  expect(database.close).toHaveBeenCalledOnce();
  for (const secret of ["PRIVATE-DIGEST", "PRIVATE-RECEIPT"]) expect(JSON.stringify(retired)).not.toContain(secret);
});
