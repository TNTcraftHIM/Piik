import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { AppPage } from "../src/client/channel/app-link";
import * as pagePlayback from "../src/client/channel/watch-page-media";
import { AppPageMedia } from "../src/client/channel/watch-media";
import { ChannelSession } from "../src/client/channel/session";
import { sourceActionKey, type SourceTarget } from "../src/client/channel/types";
import { watchSourceSchema } from "../src/client/channel/protocol";
import { canWatchInBrowser, originalWatchURL, sharedWatchEmbed } from "../src/client/channel/watch-embed-source";

afterEach(() => vi.unstubAllGlobals());

test("website locators are optional values and do not manufacture an original-page capability", () => {
  const opaque = watchSourceSchema.parse({ kind: "website" });
  expect(opaque).toEqual({ kind: "website" });
  expect(originalWatchURL(opaque)).toBeUndefined();
  expect(sharedWatchEmbed(opaque)).toBeNull();
  expect(canWatchInBrowser(opaque)).toBe(false);
  const portable = watchSourceSchema.parse({ kind: "website", mediaUrl: "https://media.test/film.mp4" });
  expect(canWatchInBrowser(portable)).toBe(true);
  expect(originalWatchURL(portable)).toBeUndefined();
  for (const field of ["url", "mediaUrl"]) {
    expect(watchSourceSchema.safeParse({ kind: "website", [field]: null }).success).toBe(false);
    expect(watchSourceSchema.safeParse({ kind: "website", [field]: "javascript:invalid" }).success).toBe(false);
  }
  expect(watchSourceSchema.safeParse({ kind: "media" }).success).toBe(false);
});

test.each(["commit", "cancel", "unknown"] as const)("source discovery survives preparation failure until %s", async finish => {
  vi.stubGlobal("window", { localStorage: { getItem: () => null } });
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("location", { origin: "https://source.test", hash: "" });
  vi.stubGlobal("history", { state: null });
  const session = new ChannelSession();
  const target: SourceTarget = { kind: "add", id: crypto.randomUUID() };
  const candidateId = crypto.randomUUID();
  const media = (name: string) => ({ id: crypto.randomUUID(), order: 0, displayURL: "https://source.test/" + name + ".mp4", name, format: "file" });
  const [a, b, c] = ["A", "B", "C"].map(media);
  let choices = [a];
  let delayDiscovery = false;
  let finishDiscovery!: () => void;
  const late = new Promise<void>(resolve => { finishDiscovery = resolve; });
  const prepare = vi.fn(async (_id: unknown) => { throw new Error("watch_media_access_denied"); });
  const catalog = vi.fn(async () => {
    if (delayDiscovery) await late;
    return { choices, indexedCandidates: [], mpdCandidates: [], reader: null, byteSource: null };
  });
  const dispose = vi.fn();
  const request = vi.fn(async (_command: unknown, reply: (event: unknown) => void) => {
    reply({ type: "watch_ready", serverTime: performance.now() });
  });
  const page = new AppPage(crypto.randomUUID(), "https://source.test/watch", async command => {
    if (command.type === "page_media_sources") return catalog();
    if (command.type === "page_media_prepare") return prepare(command.choiceId);
    if (command.type === "page_select" || command.type === "page_read" || command.type === "page_read_element")
      return { position: 0, rate: 1, readyState: 4, paused: false, duration: 20, ended: false, buffered: [] };
    throw Error("unexpected " + command.type);
  }, dispose, () => {});
  Object.assign(session, { connectApp: async () => ({ preparePage: async () => page }), request });
  const changed = () => page.receive({ type: "page_media_changed", pageId: page.id });
  try {
    await session.prepareWatchPage("room", target, page.url);
    page.receive({ type: "page_candidates", pageId: page.id, url: page.url, candidates: [{ pageURL: page.url, id: candidateId, url: null, title: "Player", duration: 20 }] });
    expect(await session.selectWatchPage("room", target, candidateId)).toBe(false);
    const sources = session.watchPage("room", target)!.watchSources!;
    expect(sources.choices).toEqual([a]);
    choices = [b];
    changed();
    await vi.waitFor(() => expect(sources.choices).toEqual([b]));
    await expect(session.selectWatchSource("room", target, { kind: "forward", id: b.id })).rejects.toThrow("watch_media_access_denied");
    choices = [c];
    changed();
    await vi.waitFor(() => expect(sources.choices).toEqual([c]));
    expect(prepare.mock.calls).toEqual([[b.id]]);
    expect(request).not.toHaveBeenCalled();

    const read = vi.spyOn(page, "read").mockRejectedValueOnce(new Error("page_candidate_unavailable"));
    await expect(session.selectWatchSource("room", target, { kind: "website" })).rejects.toThrow("page_candidate_unavailable");
    read.mockRestore();
    expect(session.watchPage("room", target)?.watchSources).toBe(sources);
    expect(dispose).not.toHaveBeenCalled();

    delayDiscovery = true;
    choices = [a];
    changed();
    expect(catalog).toHaveBeenCalledTimes(4);
    if (finish === "commit") {
      await session.selectWatchSource("room", target, { kind: "website" });
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: "start_watch", source: { kind: "website", url: page.url } }), expect.any(Function), "room", expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(dispose).not.toHaveBeenCalled();
    } else if (finish === "unknown") {
      request.mockRejectedValueOnce(new Error("unknown_outcome"));
      await expect(session.selectWatchSource("room", target, { kind: "website" })).rejects.toThrow("unknown_outcome");
      expect(dispose).toHaveBeenCalledOnce();
    } else {
      await session.cancelScreenSelection("room", target);
      expect(dispose).toHaveBeenCalledOnce();
    }
    expect(session.watchPage("room", target)).toBeUndefined();
    finishDiscovery();
    await new Promise(resolve => setTimeout(resolve, 0));
    changed();
    expect(catalog).toHaveBeenCalledTimes(4);
    expect(sources.choices).toEqual([c]);
  } finally {
    finishDiscovery();
    session.close();
  }
  expect(dispose).toHaveBeenCalledOnce();
});

function pageSession(pageURL: string | null, respond?: (command: { type: string; [key: string]: unknown }) => unknown) {
  vi.stubGlobal("window", { localStorage: { getItem: () => null } });
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("location", { origin: "https://source.test", hash: "" });
  vi.stubGlobal("history", { state: null });
  // This page's own player cannot play the site's address here, so an offer that needs it does not start.
  vi.stubGlobal("document", { documentElement: {}, createElement: () => { throw new Error("watch_media_unplayable"); } });
  const session = new ChannelSession();
  const target: SourceTarget = { kind: "add", id: crypto.randomUUID() };
  const candidateId = crypto.randomUUID();
  const choice = { id: crypto.randomUUID(), order: 0, displayURL: "https://source.test/film.mp4", name: "film.mp4", format: "file" };
  const prepare = vi.fn(async (_id: unknown) => { throw new Error("watch_media_range_unsupported"); });
  const dispose = vi.fn();
  const request = vi.fn(async (_command: unknown, reply: (event: unknown) => void) => { reply({ type: "watch_ready", serverTime: performance.now() }); });
  const page = new AppPage(crypto.randomUUID(), "https://source.test/watch", async command => {
    const response = respond?.(command);
    if (response !== undefined) return response;
    if (command.type === "page_media_sources") return { currentChoiceId: choice.id, choices: [choice], indexedCandidates: [], mpdCandidates: [], reader: null, byteSource: null };
    if (command.type === "page_media_prepare") return prepare(command.choiceId);
    if (command.type === "page_select" || command.type === "page_read" || command.type === "page_read_element")
      return { position: 0, rate: 1, readyState: 4, paused: false, duration: 20, ended: false, buffered: [] };
    throw Error("unexpected " + command.type);
  }, dispose, () => {});
  Object.assign(session, { connectApp: async () => ({ preparePage: async () => page }), request });
  const open = async () => {
    await session.prepareWatchPage("room", target, page.url);
    page.receive({ type: "page_candidates", pageId: page.id, url: page.url, candidates: [{ pageURL, id: candidateId, url: null, title: "Player", duration: 20 }] });
  };
  return { session, target, page, candidateId, choice, prepare, request, open };
}

test("when the App bytes and site address fail, the original page remains an explicit choice", async () => {
  const { session, target, page, candidateId, choice, prepare, request, open } = pageSession("https://source.test/watch");
  try {
    await open();
    await expect(session.startPageWatch("room", target, candidateId)).rejects.toThrow("watch_media_unplayable");
    expect(prepare.mock.calls).toEqual([[choice.id]]);
    expect(request).not.toHaveBeenCalled();
    expect(session.watchPreview("room", target)).toBeUndefined();
    expect(session.watchPage("room", target)?.watchSources?.choices).toEqual([choice]);
    await session.selectWatchPage("room", target, candidateId, "original-page");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: "start_watch", source: { kind: "website", url: page.url } }), expect.any(Function), "room", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(session.watchPage("room", target)).toBeUndefined();
  } finally { session.close(); }
});

test("when no offer starts, the start fails with the last reason and the page's offers stay for a choice by hand", async () => {
  const { session, target, candidateId, choice, request, open } = pageSession(null);
  try {
    await open();
    await expect(session.startPageWatch("room", target, candidateId)).rejects.toThrow("watch_media_unplayable");
    expect(request).not.toHaveBeenCalled();
    expect(session.watchPage("room", target)?.watchSources?.choices).toEqual([choice]);
    expect(session.getSnapshot().pending.has(sourceActionKey("room", target))).toBe(false);
  } finally { session.close(); }
});

test("a player address is previewed even before its response joins the frame catalog", async () => {
  const { page, session, target, open, candidateId, prepare, request } = pageSession("https://source.test/watch", command =>
    command.type === "page_media_sources" ? { currentChoiceId: null, currentURL: "https://source.test/film.mp4", choices: [], indexedCandidates: [], mpdCandidates: [], reader: null, byteSource: null } : undefined);
  const url = "https://source.test/film.mp4";
  const portable = vi.spyOn(pagePlayback, "preparePortableWatchMedia").mockRejectedValue(new Error("fixture_playback"));
  try {
    await open();
    page.receive({ type: "page_candidates", pageId: page.id, url: page.url, candidates: [{ pageURL: page.url, id: candidateId, title: "Player", url, duration: 20 }] });
    await expect(session.startPageWatch("room", target, candidateId)).rejects.toThrow("fixture_playback");
    expect(portable).toHaveBeenCalledWith(page, url, expect.any(AbortSignal), undefined, undefined);
    await expect(session.selectWatchSource("room", target, { kind: "current", url: "https://source.test/ad.mp4" }))
      .rejects.toThrow("watch_source_unavailable");
    await expect(session.selectWatchSource("room", target, { kind: "current", url })).rejects.toThrow("fixture_playback");
    expect(portable).toHaveBeenCalledTimes(2);
    expect(prepare).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  } finally { portable.mockRestore(); session.close(); }
});

test("a blob player with an early frame advertisement keeps the private source picker open", async () => {
  const ad = { id: crypto.randomUUID(), order: 0, displayURL: "https://source.test/ad.m3u8", name: "Ad", format: "hls" };
  const film = { ...ad, id: crypto.randomUUID(), order: 1, displayURL: "https://source.test/film.m3u8", name: "Film" };
  const choices = [ad];
  const { session, target, page, open, candidateId, prepare, request } = pageSession("https://source.test/watch", command =>
    command.type === "page_media_sources" ? { currentChoiceId: null, choices, indexedCandidates: [], mpdCandidates: [], reader: null, byteSource: null } : undefined);
  try {
    await open();
    await session.startPageWatch("room", target, candidateId);
    choices.push(film);
    page.receive({ type: "page_media_changed", pageId: page.id });
    await vi.waitFor(() => expect(session.watchPage("room", target)?.watchSources?.choices).toHaveLength(2));
    expect(session.watchPreview("room", target)).toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await expect(session.selectWatchSource("room", target, { kind: "forward", id: film.id })).rejects.toThrow("watch_media_range_unsupported");
    expect(prepare.mock.calls).toEqual([[film.id]]);
  } finally { session.close(); }
});

test("one address finds its own way: a media address starts, a webpage opens in the linked App", async () => {
  const { session, target, page } = pageSession("https://source.test/watch");
  const started = vi.fn(async (..._call: unknown[]) => "started" as const), opened = vi.fn(async (..._call: unknown[]) => {});
  Object.assign(session, { startWatch: started, prepareWatchPage: opened });
  const view = (session as unknown as { view: { appConnected: boolean; pagePlayer: boolean } }).view;
  try {
    expect(await session.watchTogether("room", target, " https://media.test/film.mp4 ")).toBe("started");
    expect(await session.watchTogether("room", target, page.url)).toBe("started");
    expect(started.mock.calls.map(call => call[2])).toEqual(["https://media.test/film.mp4", page.url]);
    view.appConnected = true; view.pagePlayer = true;
    expect(await session.watchTogether("room", target, page.url)).toBe("choosing");
    expect(opened).toHaveBeenCalledWith("room", target, page.url);
    // A known media address needs no page even with the App.
    expect(await session.watchTogether("room", target, "https://media.test/list.m3u8")).toBe("started");
    expect(opened).toHaveBeenCalledTimes(1);
  } finally { session.close(); }
});

test.each(["dash", "hls"] as const)("a mixed catalog commits the selected player's %s bytes", async current => {
  const dash = crypto.randomUUID(), hls = crypto.randomUUID(), videoId = crypto.randomUUID(), sourceId = crypto.randomUUID();
  const hlsBytes = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "hls" };
  const dashBytes = { ...hlsBytes, resourceId: crypto.randomUUID(), format: "dash" };
  const selected = current === "dash" ? dashBytes : hlsBytes;
  const respond = vi.fn((command: { type: string; [key: string]: unknown }) => {
    if (command.type === "page_media_sources") return {
      currentChoiceId: current === "dash" ? dash : hls,
      choices: [{ id: hls, name: "HLS", order: current === "hls" ? 0 : 1, displayURL: "https://source.test/video.m3u8", format: "hls" }],
      mpdCandidates: [{ id: dash, name: "DASH", hostname: "source.test", order: current === "dash" ? 0 : 1 }],
      indexedCandidates: [], reader: null, byteSource: null,
    };
    if (command.type === "page_media_resource" && command.action === "inspect_mpd" && command.choiceId === dash)
      return { sourceId, tracks: [{ id: videoId, kind: "video", label: "", mimeType: "video/mp4", codec: "avc1",
        language: "", role: "", width: 1280, height: 720, bandwidth: null, frameRate: null }] };
    if (command.type === "page_media_prepare_mpd" && command.sourceId === sourceId && command.videoId === videoId) return dashBytes;
    if (command.type === "page_media_prepare" && command.choiceId === hls) return hlsBytes;
    if (command.type === "page_patch_candidate" || command.type === "page_media_stop") return null;
  });
  const { session, target, page, candidateId, open, request } = pageSession("https://source.test/watch", respond);
  // Supply ready playback in Node while exercising the actual page commands and room commit.
  const playback = vi.spyOn(pagePlayback, "preparePageSuppliedWatchMedia").mockImplementation(async (_page, byteSource) =>
    Object.assign(new AppPageMedia(page, candidateId, page.hold()), { retainedByteSource: byteSource }) as unknown as pagePlayback.PageSuppliedMedia);
  try {
    await open();
    await session.startPageWatch("room", target, candidateId);
    const preview = session.watchPreview("room", target)!;
    expect(preview.retainedByteSource).toEqual(selected);
    expect(request).not.toHaveBeenCalled();
    await session.confirmWatchPreview("room", target, preview);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ type: "start_watch", byteSource: selected }), expect.any(Function), "room", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(respond.mock.calls.map(([command]) => command).filter(command => command.type.startsWith("page_media_prepare")))
      .toHaveLength(1);
  } finally { playback.mockRestore(); session.close(); }
});

test("startPageWatch skips speculative indexed reads until the user discards back to the source picker", async () => {
  const { default: initializeCore } = await import("../crates/browser/pkg/piik_browser");
  await initializeCore({ module_or_path: readFileSync("crates/browser/pkg/piik_browser_bg.wasm") });
  const hls = crypto.randomUUID(), indexedId = crypto.randomUUID();
  const hlsBytes = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "hls" };
  const indexedCandidate = { id: indexedId, order: 1, name: "Track", hostname: "source.test", totalSize: 4096, mimeType: "video/mp4" };
  const metadataReads: unknown[] = [];
  const respond = vi.fn((command: { type: string; [key: string]: unknown }) => {
    if (command.type === "page_media_sources") return {
      currentChoiceId: hls,
      choices: [{ id: hls, name: "HLS", order: 0, displayURL: "https://source.test/video.m3u8", format: "hls" }],
      mpdCandidates: [],
      indexedCandidates: [indexedCandidate],
      reader: null,
      byteSource: null,
    };
    if (command.type === "page_media_prepare" && command.choiceId === hls) return hlsBytes;
    if (command.type === "page_media_resource" && command.action === "read_metadata") {
      metadataReads.push(command);
      throw new Error("watch_indexed_unsupported");
    }
    if (command.type === "page_patch_candidate" || command.type === "page_media_stop") return null;
  });
  const { session, target, page, candidateId, open } = pageSession("https://source.test/watch", respond);
  const playback = vi.spyOn(pagePlayback, "preparePageSuppliedWatchMedia").mockImplementation(async (_page, byteSource) =>
    Object.assign(new AppPageMedia(page, candidateId, page.hold()), { retainedByteSource: byteSource }) as unknown as pagePlayback.PageSuppliedMedia);
  try {
    await open();
    await session.startPageWatch("room", target, candidateId);
    const preview = session.watchPreview("room", target)!;
    expect(preview.retainedByteSource).toEqual(hlsBytes);
    expect(metadataReads).toHaveLength(0);
    expect(session.watchPage("room", target)?.watchSources?.indexed).toEqual([]);
    await session.discardWatchPreview("room", target, preview);
    await vi.waitFor(() => expect(metadataReads.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(session.watchPage("room", target)?.watchSources?.indexed).toHaveLength(1));
  } finally { playback.mockRestore(); session.close(); }
});
