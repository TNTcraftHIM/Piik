import { afterEach, expect, test, vi } from "vitest";
import { BrowserHosting } from "../src/client/channel/browser-hosting";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelView } from "../src/client/channel/types";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test.each(["empty", "unsupported-storage-version"])("Hosted site does not open Browser room storage on Welcome (%s)", async state => {
  vi.stubGlobal("indexedDB", {});
  const storedRoomIds = vi.fn(async () => {
    if (state !== "empty") throw new Error("unsupported_storage_version");
    return [];
  });
  const load = vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: { storedRoomIds } } as never);
  const request = vi.fn(), report = vi.fn();
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", hostingMode: "hosted", rooms: [] } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request, write: vi.fn(), report, restoreChanged: vi.fn(), failures: vi.fn(),
  });
  try {
    await owner.restore("session", () => true);
    expect(load).not.toHaveBeenCalled();
    expect(storedRoomIds).not.toHaveBeenCalled();
    expect(owner.restoreFailure).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  } finally { owner.release(); }
});
