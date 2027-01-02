import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { ChannelPersonalSettings } from "../src/client/channel/components/ChannelPersonalSettings";
import { fileSize, type RoomCache } from "../src/client/channel/attachments";
import type { ChannelController, HostMediaTarget } from "../src/client/channel/types";
import { say } from "../src/client/ui/copy";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { mountReactDOM } from "./fixtures/react-dom";

type Result = Awaited<ReturnType<ChannelController["clearHostMedia"]>>;
const partial = { clearedRooms: 5, failedRooms: 2, cacheFailures: 1, compactionFailures: 0 };

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function storage() {
  const { root, container, dispatch } = mountReactDOM();
  const page = container.ownerDocument!;
  const view = Object.assign(new EventTarget(), {
    innerWidth: 1024, innerHeight: 768, HTMLIFrameElement: class {}, performance,
    requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn(),
    getComputedStyle: () => ({ direction: "ltr", getPropertyValue: () => "" }),
  });
  Object.assign(page, { body: container, defaultView: view, querySelector: () => null, querySelectorAll: () => [] });
  Object.assign(page.documentElement!, { dataset: {} });
  vi.stubGlobal("window", Object.assign(view, { document: page }));
  vi.stubGlobal("navigator", { mediaDevices: undefined });
  vi.stubGlobal("history", { state: null, pushState: vi.fn(), replaceState: vi.fn(), back: vi.fn() });
  const create = vi.mocked(page.createElement).getMockImplementation()!;
  vi.mocked(page.createElement).mockImplementation(tag => {
    const node = create(tag);
    Object.assign(node, { children: [], querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600 }) });
    if (tag === "dialog") Object.assign(node, { showModal() {}, close() {} });
    return node;
  });
  const request = deferred<Result>();
  const clear = vi.fn((_target: HostMediaTarget) => request.promise);
  const lookup = vi.fn(async (): Promise<HostMediaTarget[]> => ["domain", "app", "browser"]);
  const rooms = [{ id: "patio", name: "Patio", can: ["read"] }, { id: "garden", name: "Garden", can: ["read"] }];
  const site = { id: "site", ownerId: "self", hostingMode: "local", can: ["manage_site"], rooms };
  const roomCaches = vi.fn(async (): Promise<RoomCache[]> => []);
  const clearCache = vi.fn(async (_roomId: string) => {});
  const channel = {
    connection: "connected", sessionId: "session", self: { id: "self" }, state: { channel: site },
    pending: new Set<string>(), appConnected: true, appPort: 1234, hostMediaTargets: lookup, clearHostMedia: clear,
    attachments: { roomCaches }, clearLocalRoomCache: clearCache,
  };
  const entry = { section: "storage" as const, trigger: {} as HTMLButtonElement };
  const render = () => act(async () => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
    createElement(ChannelPersonalSettings, {
      channel: { ...channel } as unknown as ChannelController, entry, layout: "full", onLayout: vi.fn(), onClose: vi.fn(),
      shortcuts: { setRecording: vi.fn() } as unknown as Parameters<typeof ChannelPersonalSettings>[0]["shortcuts"],
    }))));
  await render();
  const row = (target: HostMediaTarget) => Array.from(container.getElementsByTagName("li"))
    .find(item => item.getElementsByTagName("strong")[0]?.textContent === say(`channel.hostMedia.target.${target}`))!;
  const click = (button: unknown) => act(async () => dispatch("click", button));
  const confirm = async (target: HostMediaTarget) => {
    await click(row(target).getElementsByTagName("button")[0]);
    await click(row(target).getElementsByTagName("button")[1]);
    expect(clear).toHaveBeenCalledWith(target);
  };
  const back = () => click(Array.from(container.getElementsByTagName("span"))
    .find(node => node.getAttribute("class") === "c3-settings-back")!.getElementsByTagName("button")[0]);
  const reopen = () => click(Array.from(container.getElementsByTagName("button"))
    .find(button => button.getAttribute("data-section") === "storage"));
  const dispose = async () => { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); };
  return { container, row, click, clear, clearCache, lookup, roomCaches, channel, site, confirm, back, reopen, render, dispose, request };
}

it.each(["failure", "partial"])("keeps the %s with the requested storage target after Back", async outcome => {
  const ui = await storage();
  try {
    await ui.confirm("browser");
    await ui.back();
    expect(ui.row("browser")).toBeUndefined();
    await act(async () => {
      if (outcome === "failure") ui.request.reject(new Error("request_timeout"));
      else ui.request.resolve(partial);
    });
    await ui.reopen();
    const message = outcome === "failure" ? say("channel.error.requestTimeout") : say("channel.hostMedia.retry", { count: "3" });
    expect(ui.row("browser").textContent).toContain(message);
    expect(ui.row("domain").textContent).not.toContain(message);
    if (outcome === "partial") expect(ui.row("browser").textContent).toContain(say("channel.hostMedia.result", { count: "4" }));
    expect(ui.clear).toHaveBeenCalledTimes(1);
  } finally { await ui.dispose(); }
});

it("keeps partial room counts through a target lookup without repeating cleanup", async () => {
  const ui = await storage();
  try {
    await ui.confirm("domain");
    const lookup = deferred<HostMediaTarget[]>();
    ui.lookup.mockReturnValueOnce(lookup.promise);
    ui.channel.appPort++;
    await ui.render();
    await act(async () => { ui.request.resolve({ ...partial, cacheFailures: 0, compactionFailures: 1 }); });
    await act(async () => { lookup.resolve(["domain", "browser"]); });
    expect(ui.row("domain").textContent).toContain(say("channel.hostMedia.retry", { count: "3" }));
    expect(ui.row("browser").textContent).not.toContain(say("channel.hostMedia.retry", { count: "3" }));
    expect(ui.clear).toHaveBeenCalledTimes(1);
  } finally { await ui.dispose(); }
});

it.each(["channel", "account", "session", "permission", "app", "disconnect"])("retires late results after changing %s and returning", async change => {
  const ui = await storage();
  try {
    const target = change === "app" || change === "disconnect" ? "app" : "domain";
    await ui.confirm(target);
    await ui.back();
    const update = async (changed: boolean) => {
      if (change === "channel") ui.site.id = changed ? "other" : "site";
      if (change === "account") ui.channel.self.id = changed ? "other" : "self";
      if (change === "session") ui.channel.sessionId = changed ? "other" : "session";
      if (change === "permission") ui.site.can = changed ? [] : ["manage_site"];
      if (change === "app") ui.channel.appPort = changed ? 4321 : 1234;
      if (change === "disconnect") ui.channel.appConnected = !changed;
      await ui.render();
    };
    await update(true);
    await update(false);
    expect(ui.lookup).toHaveBeenCalledTimes(1);
    await ui.reopen();
    await act(async () => { ui.request.reject(new Error("request_timeout")); });
    expect(ui.row(target).textContent).not.toContain(say("channel.error.requestTimeout"));
    expect(ui.clear).toHaveBeenCalledTimes(1);
  } finally { await ui.dispose(); }
});

it("closes an unsubmitted prompt on Back and rechecks available targets before offering cleanup", async () => {
  const ui = await storage();
  try {
    await ui.click(ui.row("browser").getElementsByTagName("button")[0]);
    expect(ui.row("browser").getElementsByTagName("button").length).toBe(2);
    await ui.back();
    const lookup = deferred<HostMediaTarget[]>();
    ui.lookup.mockReturnValueOnce(lookup.promise);
    await ui.reopen();
    expect(ui.row("browser")).toBeUndefined();
    await act(async () => { lookup.resolve(["browser"]); });
    expect(ui.row("browser").getElementsByTagName("button").length).toBe(1);
    expect(ui.row("domain")).toBeUndefined();
    expect(ui.clear).not.toHaveBeenCalled();
  } finally { await ui.dispose(); }
});

it("lists this device's cache by room for someone who hosts nothing, unlisted rooms in one row, and clears a row", async () => {
  const ui = await storage();
  try {
    await ui.back();
    ui.lookup.mockResolvedValue([]);
    ui.roomCaches.mockResolvedValue([{ roomId: "patio", files: 1, bytes: 512 }, { roomId: "garden", files: 3, bytes: 4_400_000 },
      { roomId: "deleted", files: 2, bytes: 6_000_000 }, { roomId: "left", files: 1, bytes: 1024 }]);
    await ui.reopen();
    const rows = () => Array.from(ui.container.getElementsByTagName("div")).filter(node => node.getAttribute("class") === "c3-removal-row");
    const size = (count: string, bytes: number) => say("room.settings.localCacheSize", { count, size: fileSize(bytes) });
    expect(rows().map(row => row.textContent)).toEqual([
      "Garden" + size("3", 4_400_000) + say("room.settings.clear"), "Patio" + size("1", 512) + say("room.settings.clear"),
      say("room.settings.localCacheUnlisted") + size("3", 6_001_024) + say("room.settings.clear")]);
    expect(ui.container.textContent).not.toContain(say("channel.hostMedia.title"));
    await ui.click(rows()[0]!.getElementsByTagName("button")[0]);
    expect(rows()[0]!.textContent).toContain(say("room.settings.confirmClearLocalCache", { name: "Garden" }));
    await ui.click(rows()[0]!.getElementsByTagName("button")[1]);
    expect(ui.clearCache).toHaveBeenCalledExactlyOnceWith("garden");
    expect(rows()[0]!.textContent).toContain(say("room.cache.cleared"));
    expect(rows()[1]!.textContent).toContain(size("1", 512));
    await ui.click(rows()[2]!.getElementsByTagName("button")[0]);
    await ui.click(rows()[2]!.getElementsByTagName("button")[1]);
    expect(ui.clearCache.mock.calls).toEqual([["garden"], ["deleted"], ["left"]]);
    expect(rows()[2]!.textContent).toContain(say("room.cache.cleared"));
  } finally { await ui.dispose(); }
});

it("requires a new confirmation if another room leaves the list while clearing unlisted rooms", async () => {
  const ui = await storage();
  try {
    await ui.back();
    ui.roomCaches.mockResolvedValue([{ roomId: "garden", files: 1, bytes: 128 }, { roomId: "gone", files: 1, bytes: 512 }]);
    await ui.reopen();
    const unlisted = () => Array.from(ui.container.getElementsByTagName("div")).find(node =>
      node.getAttribute("class") === "c3-removal-row" && node.textContent?.includes(say("room.settings.localCacheUnlisted")))!;
    await ui.click(unlisted().getElementsByTagName("button")[0]);
    expect(unlisted().getElementsByTagName("button")).toHaveLength(2);
    ui.site.rooms = [];
    await ui.render();
    expect(unlisted().getElementsByTagName("button")).toHaveLength(1);
    expect(ui.clearCache).not.toHaveBeenCalled();
  } finally { await ui.dispose(); }
});

it("retires the previous participant's inventory and ignores a late refresh", async () => {
  const ui = await storage();
  try {
    await ui.back();
    const old = deferred<RoomCache[]>();
    ui.roomCaches.mockReturnValueOnce(old.promise).mockResolvedValue([]);
    await ui.reopen();
    ui.channel.sessionId = "next";
    ui.channel.self.id = "next-person";
    await ui.render();
    await act(async () => { old.resolve([{ roomId: "garden", files: 1, bytes: 512 }]); });
    expect(ui.container.textContent).not.toContain("Garden");
    expect(ui.container.textContent).toContain(say("room.settings.localCacheEmpty"));
  } finally { await ui.dispose(); }
});

it.each(["failure", "regroup", "identity", "refresh"] as const)("scopes the remaining files during an unlisted clear (%s)", async outcome => {
  const ui = await storage();
  try {
    await ui.back();
    const first = deferred<void>();
    ui.clearCache.mockImplementationOnce(() => first.promise);
    ui.roomCaches.mockResolvedValue(["garden", "gone", "left"].map((roomId, i) => ({ roomId, files: i + 1, bytes: 100 * (i + 1) })));
    ui.site.rooms = [];
    await ui.reopen();
    const row = () => Array.from(ui.container.getElementsByTagName("div")).find(node =>
      node.getAttribute("class") === "c3-removal-row" && node.textContent?.includes(say("room.settings.localCacheUnlisted")))!;
    const clear = async () => {
      await ui.click(row().getElementsByTagName("button")[0]);
      await ui.click(row().getElementsByTagName("button")[1]);
    };
    if (outcome === "failure") ui.clearCache.mockRejectedValueOnce(new Error("storage_failed"));
    await clear();
    if (outcome !== "failure") expect(ui.clearCache.mock.calls).toEqual([["garden"]]);
    if (outcome === "regroup") ui.site.rooms = [{ id: "garden", name: "Garden", can: ["read"] }];
    if (outcome === "identity") { ui.channel.sessionId = "next"; ui.channel.self.id = "other"; }
    if (outcome === "refresh") {
      ui.channel.pending.add("host-media:browser");
      await ui.render();
      ui.roomCaches.mockResolvedValue([{ roomId: "garden", files: 4, bytes: 400 }]);
      ui.channel.pending.clear();
    }
    await ui.render();
    await act(async () => { first.resolve(); });
    const size = (files: number) => say("room.settings.localCacheSize", { count: String(files), size: fileSize(100 * files) });
    if (outcome === "failure") {
      expect(row().textContent).toContain(size(2));
      expect(row().textContent).not.toContain(say("room.cache.cleared"));
      await clear();
      expect(ui.clearCache.mock.calls).toEqual([["garden"], ["gone"], ["left"], ["gone"]]);
      expect(row().textContent).toContain(say("room.cache.cleared"));
    } else {
      expect(ui.clearCache.mock.calls).toEqual([["garden"]]);
      expect(row().textContent).toContain(size(outcome === "identity" ? 6 : outcome === "refresh" ? 4 : 5));
      if (outcome === "regroup") expect(ui.container.textContent).toContain("Garden" + say("room.cache.cleared"));
      else expect(ui.container.textContent).not.toContain(say("room.cache.cleared"));
    }
  } finally { await ui.dispose(); }
});
