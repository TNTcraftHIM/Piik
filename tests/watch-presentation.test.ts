import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PictureComic } from "../src/client/channel/components/ChannelMedia";
import { ChannelWatchVideo, WatchPeerAction } from "../src/client/channel/components/ChannelWatchVideo";
import type { ComicKind } from "../src/client/components/living/Comic";
import { ChannelStage, SourceAudience, type WatchStageSource } from "../src/client/channel/components/ChannelStage";
import { watchAudience, type AudiencePerson } from "../src/client/channel/presentation";
import { Glyph } from "../src/client/ui/icons";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { AppPageMedia, type WatchMediaEvent, type WatchMediaPatch } from "../src/client/channel/watch-media";
import { setCopy, t, type Lang } from "../src/client/ui/copy";
import { ChannelSettingsError } from "../src/client/channel/components/ChannelSettingsDialog";
import { channelErrorPresentation } from "../src/client/ui/error-presentation";
import { locales } from "../src/client/locales";
import { WatchSourceDialog } from "../src/client/channel/components/WatchSourceDialog";
import { completeWatchURL, hasUnsupportedWatchScheme, snapshotSchema, watchEntryURL, watchMediaSource } from "../src/client/channel/protocol";
import { channelErrorCopy } from "../src/client/ui/error-presentation";
import { PrivateWatchPreview } from "../src/client/channel/components/PrivateWatchPreview";
import type { WatchMedia } from "../src/client/channel/watch-media";
import type { ChannelController } from "../src/client/channel/types";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";

vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({ ChannelRoomTool: () => null }));
vi.mock("../src/client/components/living/Header", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/components/living/Header")>(), HeaderControls: () => null,
}));

vi.mock("../src/client/channel/components/ChannelSettingsDialog", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/client/channel/components/ChannelSettingsDialog")>();
  return { ...actual, ChannelSettingsDialog: ({ children, error }: Parameters<typeof actual.ChannelSettingsDialog>[0]) =>
    createElement("div", null, children, createElement(actual.ChannelSettingsError, { error: error ?? null })) };
});

const watchButtonClicks = vi.hoisted(() => new Map<string, () => void>());
vi.mock("../src/client/components/living/primitives", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/client/components/living/primitives")>();
  return { ...actual, Btn: (props: Parameters<typeof actual.Btn>[0]) => {
    if (typeof props.title === "string" && props.onClick) watchButtonClicks.set(props.title, props.onClick);
    return createElement(actual.Btn, props);
  } };
});

function withWatchDocument(render: () => string): string {
  vi.stubGlobal("document", {});
  try { return render(); } finally { vi.unstubAllGlobals(); }
}

function watchTimeReadout(html: string): string | undefined {
  return html.match(/<span class="c3-watch-time"[^>]*>(.*?)<\/span>/)?.[1].replace(/<[^>]+>/g, "");
}

const shareTarget = { kind: "add", id: "picker" } as const;

describe("Webpage watch presentation", () => {
  it("keeps private preview mute independent of output suppression and honors device-owned volume", () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("CSS", { supports: () => true });
    const element = { muted: true, volume: 1, matches: (selector: string) => selector === ":volume-locked" };
    const audio = { muted: false };
    const media = { presentation: { kind: "video", element, audio } } as unknown as WatchMedia;
    try {
      watchButtonClicks.delete("playback.mute");
      const html = renderToStaticMarkup(createElement(PrivateWatchPreview, { media, busy: false,
        confirmLabel: "watch.startVideo", discardLabel: "common.cancel", onConfirm() {}, onDiscard() {} }));
      watchButtonClicks.get("playback.mute")!();
      expect(audio.muted).toBe(true);
      expect(element.muted).toBe(true);
      expect(html).toContain("Adjust the volume on your device.");
      expect(html).not.toContain('aria-label="Volume"');
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(["embed", "external"] as const)("moves a viewer to the shared position when %s media plays again, and offers the action when that move did not land", async kind => {
    vi.useFakeTimers();
    setCopy({ lang: "en" });
    let readyState = 3, position = 0;
    const patch = vi.fn(async (_value: WatchMediaPatch) => {});
    const player = new WatchPlayer("room", false, {
      presentation: kind === "embed" ? { kind, element: {} as HTMLElement, setVisible() {}, mounted() {} } : { kind },
      ready: async () => {}, listen: () => () => {}, close() {}, patch,
      read: async () => ({ position, readyState, duration: 120, paused: false, ended: false, buffered: null, rate: 1 }),
    }, () => {});
    const render = () => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: false, paused: false, label: "Video", presentation: "full", disabled: false,
      website: true, originalPageAvailable: false, theaterMode: false, onToggleTheater() {},
      onPlayback() {}, onResume: () => player.resume(), onFocusWindow() {},
    }));
    try {
      await player.ready();
      const now = performance.now();
      player.calibrate(now, now, now);
      player.update({ timeline: "media", position: 0, paused: false, rate: 1, anchorTime: now });
      await vi.advanceTimersByTimeAsync(0);
      readyState = 1;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(render()).not.toContain('aria-label="Sync playback"');
      readyState = 3;
      await vi.advanceTimersByTimeAsync(1000);
      // The room did not wait. The player that plays again rejoins the shared position by itself.
      expect(patch.mock.calls.filter(([value]) => "position" in value)).toEqual([[{ position: 11 }]]);
      expect(player.blockedReason).toBeNull();
      expect(render()).not.toContain('aria-label="Sync playback"');
      // This player did not move, so the explicit action is offered at the next look.
      await vi.advanceTimersByTimeAsync(1000);
      expect(render()).toContain('aria-label="Sync playback"');
      readyState = 0;
      await vi.advanceTimersByTimeAsync(1000);
      expect(render()).not.toContain('aria-label="Sync playback"');
      readyState = 3;
      await vi.advanceTimersByTimeAsync(1000);
      // The wait that followed the move is the move's own cost and is not rejoined from again.
      expect(patch.mock.calls.filter(([value]) => "position" in value)).toHaveLength(1);
      expect(render()).toContain('aria-label="Sync playback"');
      patch.mockClear();
      await watchButtonClicks.get("watch.resync")!();
      expect(patch.mock.calls.filter(([value]) => "position" in value)).toEqual([[{ position: 14 }]]);
      // Dispatch alone cannot establish that the iframe moved.
      await vi.advanceTimersByTimeAsync(1000);
      expect(render()).toContain('aria-label="Sync playback"');
      position = 16;
      await vi.advanceTimersByTimeAsync(1000);
      expect(render()).not.toContain('aria-label="Sync playback"');
    } finally { player.close(); vi.useRealTimers(); }
  });
  it("keeps a lagging viewer's Sync action on the controls while the picture stays visible", async () => {
    vi.useFakeTimers();
    setCopy({ lang: "en" });
    vi.stubGlobal("document", { fullscreenEnabled: false });
    const video = { ownerDocument: document, parentElement: null, readyState: 4, videoWidth: 640, paused: false, volume: 1, muted: false } as unknown as HTMLVideoElement;
    let position = 0, readyState = 4;
    const player = new WatchPlayer("room", false, {
      presentation: { kind: "video", element: video },
      ready: async () => {}, listen: () => () => {}, close() {},
      patch: async value => { if (value.position !== undefined) position = value.position; },
      read: async () => ({ position, readyState, duration: 120, paused: false, ended: false, buffered: [[position, position + 5]], rate: 1 }),
    }, vi.fn());
    const render = () => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: false, paused: false, label: "Video", presentation: "full", disabled: false,
      website: true, originalPageAvailable: false, theaterMode: false, onToggleTheater() {},
      onPlayback() {}, onResume: () => player.resume(), onFocusWindow() {},
    }));
    try {
      const now = performance.now();
      player.calibrate(now, now, now);
      player.update({ timeline: "media", position, paused: false, rate: 1, anchorTime: now });
      await player.ready();
      player.presentFrame();
      readyState = 2;
      await vi.advanceTimersByTimeAsync(21_000);
      readyState = 4;
      await vi.advanceTimersByTimeAsync(1000);
      expect(player.resyncAvailable).toBe(true);
      const html = render();
      expect(html).toMatch(/c3-watch-controls.*aria-label="Sync playback"/);
      expect(html).not.toContain("c3-mini-message");
      expect(html).not.toContain("data-message=");
      await watchButtonClicks.get("watch.resync")!();
      expect(position).toBe(22);
      expect(render()).not.toContain('aria-label="Sync playback"');
    } finally { player.close(); vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it("reserves a native slot only for a full stage with a local page and shell bridge", () => {
    const render = (pageId?: string, nativeStage = true, selected = true, separateWindow = false) => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player: { video: null, media: { page: { id: pageId, separateWindow, selectedCandidateId: selected ? "selected" : undefined } }, presentation: { kind: "external" } } as unknown as WatchPlayer,
      owned: false, paused: true, label: "Original page", presentation: "full", disabled: false,
      website: true, originalPageAvailable: true, theaterMode: false, onToggleTheater: vi.fn(),
      nativeStage, onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
    }));
    withWatchDocument(() => {
      vi.stubGlobal("window", {});
      expect(render("local")).not.toContain("c3-watch-native-slot");
      window.piikMountWatchPage = vi.fn();
      expect(render("local")).toContain("c3-watch-native-slot");
      expect(render()).not.toContain("c3-watch-native-slot");
      expect(render("local", false)).not.toContain("c3-watch-native-slot");
      expect(render("local", true, false)).not.toContain("c3-watch-native-slot");
      const external = render("local", true, true, true);
      expect(external).not.toContain("c3-watch-native-slot");
      expect(external).toContain("Show video in room");
      return "";
    });
  });
  it("can return a detached original webpage to the room while autoplay is blocked", async () => {
    let notify!: (event: WatchMediaEvent) => void;
    const showInRoom = vi.fn(), onResume = vi.fn();
    const media = new AppPageMedia({ id: "page", selectedCandidateId: "video", separateWindow: true, showInRoom,
      read: async () => ({ position: 0, paused: false, rate: 1, duration: 50, readyState: 4, ended: false, buffered: [[0, 50]] }),
      patch: async () => {}, listen: changed => { notify = changed; return () => {}; }, focus: async () => {}, close() {},
    });
    const player = new WatchPlayer("room", false, media, () => {});
    try {
      await media.opening;
      notify("blocked");
      expect(player.blockedReason).toBe("autoplay");
      setCopy({ lang: "en" });
      const html = withWatchDocument(() => {
        vi.stubGlobal("window", { piikMountWatchPage() {} });
        return renderToStaticMarkup(createElement(ChannelWatchVideo, {
          player, owned: false, paused: false, label: "Original page", presentation: "full", disabled: false,
          website: true, originalPageAvailable: true, nativeStage: true, theaterMode: false,
          onToggleTheater: vi.fn(), onPlayback: vi.fn(), onFocusWindow: vi.fn(), onResume,
        }));
      });
      expect(html.match(/class="c3-mini-message"/g)).toHaveLength(1);
      for (const title of ["Start local playback", "Show video in room", "Return to playback window"])
        expect(html).toContain(`aria-label="${title}"`);
      watchButtonClicks.get("watch.showInRoom")!();
      expect(showInRoom).toHaveBeenCalledOnce();
      expect(onResume).not.toHaveBeenCalled();
      expect(player.blockedReason).toBe("autoplay");
    } finally { player.close(); }
  });
  it("switches an original webpage to its direct URL without a peer offer", () => {
    setCopy({ lang: "en" });
    const onDirect = vi.fn();
    const html = withWatchDocument(() => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player: { video: null, presentation: { kind: "external" }, media: {} } as unknown as WatchPlayer,
      owned: false, paused: false, label: "Page", presentation: "full", theaterMode: false, disabled: false,
      website: true, originalPageAvailable: true, onFocusWindow: vi.fn(), onToggleTheater: vi.fn(),
      onResume: vi.fn(), onPlayback: vi.fn(), receiving: { peerAvailable: false,
        mode: "direct", browserSource: true, onDirect, onPeer: vi.fn() },
    })));
    const direct = html.match(/<button[^>]*aria-label="Play directly from website"[^>]*>/)?.[0];
    expect(direct).toBeDefined();
    expect(direct).toContain('aria-pressed="false"');
    expect(direct).not.toContain("disabled");
    watchButtonClicks.get("watch.forward.direct")?.();
    expect(onDirect).toHaveBeenCalledOnce();
  });
  it.each(["video", "embed", "external"] as const)("offers the viewer original page in playback settings for %s", kind => {
    setCopy({ lang: "en" });
    const render = (owned: boolean, available: boolean, error: string | null = null) => withWatchDocument(() =>
      renderToStaticMarkup(createElement(ChannelWatchVideo, {
        player: { presentation: { kind }, video: kind === "video" ? { ownerDocument: document } : null, media: {}, error } as unknown as WatchPlayer,
        owned, paused: false, label: "Source", presentation: "full", disabled: false, website: true,
        originalPageAvailable: available, onAppWatch: vi.fn(), onFocusWindow: vi.fn(), theaterMode: false,
        onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(),
      })));
    const label = t("en", "watch.openPage");
    const html = render(false, true);
    expect(html.slice(html.indexOf("c3-watch-receiving"))).toContain(label);
    const failed = render(false, true, "watch_media_failed");
    expect(failed.slice(failed.indexOf("c3-watch-receiving"))).not.toContain(label);
    expect(failed).toContain(label);
    expect(render(true, true)).not.toContain(label);
    expect(render(false, false)).not.toContain(label);
  });

  it.each(["video", "external"])("allows the sharer to pause a buffering %s after the room clock stops", kind => {
    setCopy({ lang: "en" });
    watchButtonClicks.clear();
    const video = kind === "video" ? { get ownerDocument() { return document; }, paused: false } : null;
    const player = { video, presentation: { kind, ...(video && { element: video }) }, media: {},
      mediaState: { paused: false, position: 12, duration: 120, rate: 1 }, error: null } as unknown as WatchPlayer;
    const onPlayback = vi.fn();
    const html = withWatchDocument(() => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: true, paused: true, label: "Buffering source", presentation: "full", disabled: false,
      website: false, originalPageAvailable: false, theaterMode: false, onToggleTheater: vi.fn(),
      onPlayback, onResume: vi.fn(), onFocusWindow: vi.fn(),
    })));
    expect(html).toContain('aria-label="' + t("en", "watch.pause") + '"');
    watchButtonClicks.get("watch.pause")?.();
    expect(onPlayback).toHaveBeenCalledExactlyOnceWith({ paused: true });
  });

  it("keeps shared seek and speed with the sharer while viewers see read-only progress", () => {
    setCopy({ lang: "en" });
    const player = { video: null, presentation: { kind: "external" }, media: {},
      mediaState: { position: 12, duration: 120, rate: 1 }, error: null } as unknown as WatchPlayer;
    const render = (owned: boolean) => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned, paused: true, label: "Owned source", presentation: "full", disabled: false,
      website: true, originalPageAvailable: true, theaterMode: false, onToggleTheater: vi.fn(),
      onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
      receiving: { peerAvailable: true, mode: "direct", browserSource: true, onPeer: vi.fn(), onDirect: vi.fn() },
    }));
    const owner = render(true), viewer = render(false);
    expect(owner).toContain('aria-label="Playback progress for everyone"');
    expect(owner).toContain('aria-valuetext="0:12 / 2:00"');
    expect(watchTimeReadout(viewer)).toBe("0:12 / 2:00");
    expect(owner).toMatch(/popover="auto"[\s\S]*<select[^>]*aria-label="Playback speed for everyone"/);
    expect(viewer).toMatch(/<progress[^>]*max="120"[^>]*value="12"/);
    expect(viewer).not.toContain('type="range"');
    expect(viewer).toContain("Playback follows the sharer. Volume only affects you.");
    expect(viewer).not.toContain('aria-label="Playback progress for everyone"');
    expect(viewer).not.toContain('aria-label="Playback speed for everyone"');
  });
  it("labels program-time playback by distance from its live edge, not an elapsed epoch", () => {
    setCopy({ lang: "en" });
    const epoch = 1794744000;
    const player = { video: null, presentation: { kind: "external" }, media: {}, error: null,
      mediaState: { position: epoch + 10, duration: null, rate: 1,
        live: { active: true, seekable: [[epoch, epoch + 30]], syncPosition: epoch + 27 } } } as unknown as WatchPlayer;
    const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: true, paused: true, label: "Live source", presentation: "full", disabled: false,
      website: true, originalPageAvailable: true, theaterMode: false, onToggleTheater: vi.fn(),
      onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
    }));
    expect(html).toContain(`aria-valuetext="${t("en", "watch.liveDelay", { seconds: "20" })}"`);
    expect(html).not.toContain(' / ');
  });
  it.each([
    { appConnected: false, pagePlayer: false, connectAdvice: true },
    { appConnected: true, pagePlayer: false, connectAdvice: false },
    { appConnected: true, pagePlayer: true, connectAdvice: false },
  ])("uses the connected App's webpage capability in source advice: %j", ({ appConnected, pagePlayer, connectAdvice }) => {
    setCopy({ lang: "en" });
    const channel = { appConnected, pagePlayer, pending: new Set(), watchPage: () => undefined,
      watchPreview: () => undefined, sourceSelectionCommitting: () => false } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(WatchSourceDialog, { channel, roomId: "room", target: shareTarget, onClose: vi.fn() }));
    expect(html.includes(t("en", "watch.connectApp"))).toBe(connectAdvice);
    // One action, whatever the address turns out to be: the kind of address is not a question for its person.
    expect(html.match(/<button[^>]*type="submit"[^>]*>/g)).toHaveLength(1);
    expect(html).toMatch(/type="submit"[^>]*aria-label="Start watching together"[^>]*disabled/);
    expect(html).not.toContain("Open webpage and select video");
  });

  it.each([
    ["https://video.test/example.MP4?quality=hd", true, true],
    ["https://video.test/stream.m3u8?token=signed", true, true],
    ["https://video.test/stream.mpd?token=signed", true, true],
    ["https://video.test/stream.mpd?token=signed", true, false],
    ["https://video.test/watch?id=42", false, true],
  ] as const)("chooses the default playback entry for %s (direct %s, App connected %s)", (initialURL, direct, appConnected) => {
    setCopy({ lang: "en" });
    const channel = { appConnected, pagePlayer: appConnected, pending: new Set(), watchPage: () => undefined,
      watchPreview: () => undefined, sourceSelectionCommitting: () => false } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(WatchSourceDialog, {
      channel, roomId: "room", target: shareTarget, initialURL, onClose: vi.fn(),
    }));
    const action = direct ? "Start watching together" : "Open webpage and select video";
    expect(html.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).toContain(`aria-label="${action}"`);
    expect(html.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).not.toContain("disabled");
    expect(html).not.toContain(t("en", "watch.connectApp"));
    expect(direct || appConnected).toBe(true);
  });

  it.each([true, false])("explains an unsupported protocol without suggesting the App (connected=%s)", connected => {
    setCopy({ lang: "en" });
    const channel = { appConnected: connected, pagePlayer: connected, pending: new Set(), watchPage: () => undefined,
      watchPreview: () => undefined, sourceSelectionCommitting: () => false } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(WatchSourceDialog, {
      channel, roomId: "room", target: shareTarget, initialURL: "ftp://video.test/stream.m3u8", onClose: vi.fn(),
    }));
    expect(html).toMatch(/type="submit"[^>]*aria-label="Start watching together"[^>]*disabled=""/);
    expect(html).toContain(t("en", "client.bookmarks.invalidAddress"));
    expect(html).toContain('aria-invalid="true"');
    expect(html).not.toContain(t("en", "watch.connectApp"));
  });

  it("defaults bare watch addresses to HTTPS while preserving paths, queries, hashes and explicit HTTP", () => {
    expect(watchEntryURL("bilibili.com/video/BV1xx?p=2#t=30")?.href).toBe("https://bilibili.com/video/BV1xx?p=2#t=30");
    expect(watchEntryURL("www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s")?.href).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s");
    expect(watchEntryURL("example.com:8443/live.m3u8?token=a#frag")?.href).toBe("https://example.com:8443/live.m3u8?token=a#frag");
    expect(watchEntryURL("localhost:8080/video.mp4")?.href).toBe("https://localhost:8080/video.mp4");
    expect(watchEntryURL("[::1]:8080/video.mp4")?.href).toBe("https://[::1]:8080/video.mp4");
    expect(watchEntryURL("http://192.168.1.5:8080/movie.mp4?k=1#t=12")?.href).toBe("http://192.168.1.5:8080/movie.mp4?k=1#t=12");
    expect(watchEntryURL("http://intranet/movie.mp4")?.href).toBe("http://intranet/movie.mp4");
    expect(watchMediaSource("video.test/clip.mp4?q=hd#t=5")).toEqual({ kind: "media", url: "https://video.test/clip.mp4?q=hd#t=5" });
    expect(completeWatchURL("video.test/watch?id=42#part=2")).toBe("https://video.test/watch?id=42#part=2");
    expect(completeWatchURL("http://video.test/watch?id=42")).toBe("http://video.test/watch?id=42");
    expect(completeWatchURL("ftp://video.test/stream.m3u8")).toBe("ftp://video.test/stream.m3u8");

    for (const invalid of ["ftp://video.test/a.mp4", "javascript:alert(1)", "file:///tmp/a.mp4", "data:video/mp4,xx", "mailto:a@b.com", "about:blank"]) {
      expect(watchEntryURL(invalid)).toBeNull();
      expect(hasUnsupportedWatchScheme(invalid)).toBe(true);
      expect(() => watchMediaSource(invalid)).toThrow("invalid_watch_url");
    }
    for (const invalid of ["", "hello", "/video.mp4", "//video.test/a.mp4", "user:pass@video.test/a.mp4", "https://user:pass@video.test/a.mp4"]) {
      expect(watchEntryURL(invalid)).toBeNull();
    }
    expect(channelErrorCopy("invalid_watch_url")?.message).toBe("client.bookmarks.invalidAddress");

    setCopy({ lang: "en" });
    const channel = { appConnected: true, pagePlayer: true, pending: new Set(), watchPage: () => undefined,
      watchPreview: () => undefined, sourceSelectionCommitting: () => false } as unknown as ChannelController;
    const directHtml = renderToStaticMarkup(createElement(WatchSourceDialog, {
      channel, roomId: "room", target: shareTarget, initialURL: "video.test/example.MP4?quality=hd#t=9", onClose: vi.fn(),
    }));
    expect(directHtml.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).toContain('aria-label="Start watching together"');
    expect(directHtml.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).not.toContain("disabled");

    const pageHtml = renderToStaticMarkup(createElement(WatchSourceDialog, {
      channel, roomId: "room", target: shareTarget, initialURL: "video.test/watch?id=42#part=2", onClose: vi.fn(),
    }));
    expect(pageHtml.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).toContain('aria-label="Open webpage and select video"');
    expect(pageHtml.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).not.toContain("disabled");
  });

  it.each([[undefined, true], ["watch", true], [undefined, false]] as const)(
    "names each candidate for share and watch selection (%s, %s)",
    (activityId, hasURL) => {
      setCopy({ lang: "en" });
      const channel = { pending: new Set(), sourceSelectionCommitting: () => false, watchPreview: () => undefined,
        watchPage: () => ({ candidates: [
          { id: "video", url: hasURL ? "https://video.test/video.mp4" : undefined },
          { id: "named", title: "Evening clip" },
        ] }),
      } as unknown as ChannelController;
      const html = renderToStaticMarkup(createElement(WatchSourceDialog, { channel, roomId: "room", target: activityId ?? shareTarget, onClose: vi.fn() }));
      expect(html).toContain('aria-label="Select video 1"');
      expect(html).toContain('aria-label="Select video Evening clip"');
    },
  );

  it.each([true, false])("offers original-page sharing with access guidance for a direct candidate=%s", direct => {
    setCopy({ lang: "en" });
    const channel = { appConnected: true, pagePlayer: true, pending: new Set(), watchPreview: () => undefined,
      sourceSelectionCommitting: () => false, watchPage: () => ({ url: "https://video.test/player", candidates: [{ id: "player", pageURL: "https://video.test/player" }],
        watchSources: { candidateId: "player", choices: direct ? [{ id: "video", name: "Owned video", order: 0, displayURL: "https://video.test/video.mp4", format: "file" }] : [], indexed: [], mpd: [] } }),
    } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(WatchSourceDialog, { channel, roomId: "room", target: shareTarget, onClose: vi.fn() }));
    expect(html).toContain(t("en", "watch.browserSource.originalHelp"));
    const originalPage = html.match(/<button[^>]*aria-label="Sync video on its webpage"[^>]*>/)?.[0];
    expect(originalPage).toBeDefined();
    expect(originalPage).not.toContain("disabled");
    expect(html.match(/<button[^>]*aria-label="Owned video"/g) ?? []).toHaveLength(direct ? 1 : 0);
    expect(/<summary\b[^>]*>(?:(?!<\/summary>).)*Playback method<\/summary>/.test(html)).toBe(direct);
    if (direct) {
      expect(html).toContain('<option value="forward" selected="">'+t("en", "watch.forward.originFallback")+'</option>');
      expect(html).toContain('<option value="direct">'+t("en", "watch.forward.direct")+'</option>');
    }
  });

  it("keeps the player's unobserved address available for a private preview retry", () => {
    setCopy({ lang: "en" });
    const candidate = { id: "player", pageURL: null, title: "Film", url: "https://video.test/film.mp4", duration: 60 };
    const page = { pageId: "page", url: "https://video.test", candidates: [candidate], watchSources: {
      candidateId: candidate.id, currentURL: candidate.url, choices: [], indexed: [], mpd: [],
    } };
    const channel = { pending: new Set(), watchPreview: () => undefined, watchPage: () => page,
      sourceSelectionCommitting: () => false } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(WatchSourceDialog, { channel, roomId: "room", target: shareTarget, onClose: vi.fn() }));
    expect(html).toMatch(/<button[^>]*aria-label="Local preview"(?![^>]*disabled)/);
    expect(html).toContain(`aria-label="${t("en", "watch.forward.direct")}"`);
  });

  it.each([false, true])("a candidate without a webpage locator retains media choices after inspection=%s", inspected => {
    setCopy({ lang: "en" });
    const candidate = { id: "player", pageURL: null, title: "Popup video", url: null, duration: 60 };
    const page = { url: "https://root.test/", candidates: [candidate], ...(inspected && { watchSources: {
      candidateId: candidate.id, choices: [{ id: "file", name: "Video", order: 0, displayURL: "https://media.test/film.mp4", format: "file" }], indexed: [], mpd: [],
    } }) };
    const channel = { appConnected: true, pagePlayer: true, pending: new Set(), watchPreview: () => undefined,
      sourceSelectionCommitting: () => false, watchPage: () => page } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(WatchSourceDialog, { channel, roomId: "room", target: shareTarget, onClose: vi.fn() }));
    expect(html).not.toContain('aria-label="Sync video on its webpage"');
    expect(html).not.toContain(t("en", "watch.browserSource.originalHelp"));
    expect(html).toContain(inspected ? 'aria-label="Video"' : 'aria-label="Select video Popup video"');
    if (inspected) {
      expect(html.match(/<button[^>]*aria-label="Video"/g)).toHaveLength(1);
      expect(html).toMatch(/<summary\b[^>]*>(?:(?!<\/summary>).)*Playback method<\/summary>/);
      expect(html).toMatch(/<button[^>]*aria-label="Local preview"(?![^>]*disabled)/);
      expect(html).not.toContain('aria-label="Start watching together"');
    }
  });


  it.each([
    [["watch_live_hls_unsupported", "watch_media_encryption_unsupported", "watch_media_encoding_unsupported", "watch_media_range_unsupported", "watch_media_size_unavailable", "watch_manifest_extension_unsupported", "watch_manifest_limit", "watch_resource_limit", "watch_mp4_parse_failed", "watch_indexed_unsupported", "invalid_watch_index"], "watch.forward.unsupported", false],
    [["watch_media_decode_failed"], "watch.decodeFailed", false],
    [["watch_source_inspection_unavailable"], "watch.sourceAccessRequired", false],
    [["watch_media_unsupported", "watch_mp4_mse_unavailable"], "watch.playbackUnsupported", false],
    [["watch_page_unavailable", "watch_page_closed", "page_player_closed"], "watch.forward.sourceUnavailable", false],
    [["watch_invalid_manifest", "watch_media_credentials_unavailable", "watch_media_unavailable", "watch_media_changed", "watch_media_truncated", "invalid_watch_range_response", "watch_resource_unavailable", "watch_source_unavailable", "watch_source_failed", "watch_source_changed", "watch_source_retired"], "watch.forward.sourceUnavailable", false],
    [["watch_source_busy", "watch_read_busy"], "watch.forward.busy", false],
    [["watch_media_timeout"], "watch.forward.readTimeout", false],
    [["watch_source_already_active"], "watch.forward.active", false],
    [["watch_peer_requires_secure_context"], "watch.forward.secure", false],
    [["watch_peer_unavailable"], "watch.forward.failed", false],
    [["watch_path_unavailable"], "channel.error.roomCommunicationFailed", true],
  ] as const)("presents %j with actionable copy from %s", (errors, key, connectionHelp) => {
    for (const lang of Object.keys(locales) as Lang[]) {
      for (const error of errors) {
        expect(channelErrorPresentation(error, key => t(lang, key))).toEqual({ message: t(lang, key), connectionHelp });
      }
    }
  });

  it("shows source reading failures in the existing action error panel", () => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(ChannelSettingsError, { error: "watch_media_credentials_unavailable" }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("Couldn’t read this video source");
    expect(html).not.toMatch(/sign-in|original webpage|Connect Piik App/);
    expect(html).not.toContain("identity");
  });

  it.each([
    ["watch_media_access_denied", "watch.mediaAccessDenied", true],
    ["unknown_code", "channel.error.actionFailed", false],
    ["deferred_module_load_failed", "channel.error.deferredModuleLoad", false],
  ] as const)("shows the source dialog message and available guide for %s", (error, key, guide) => {
    setCopy({ lang: "en" });
    const page = { url: "https://video.test/", candidates: [], watchSources: { choices: [], indexed: [], mpd: [], error } };
    const channel = { pending: new Set(), watchPreview: () => undefined, watchPage: () => page,
      sourceSelectionCommitting: () => false } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(WatchSourceDialog, { channel, roomId: "room", target: shareTarget, onClose: vi.fn() }));
    expect(html).toContain(`role="alert">${t("en", key)}</p>`);
    expect(html.includes("#watch-a-webpage-video-together")).toBe(guide);
  });

  it.each([
    ["full", false, true], ["thumbnail", false, false], ["full", true, false],
  ] as const)("keeps the source refusal visible for %s with retry pending=%s", (presentation, retryPending, guide) => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player: { video: null, presentation: { kind: "external" }, media: {}, error: "watch_media_access_denied" } as unknown as WatchPlayer,
      owned: false, paused: true, label: "Video", presentation, retryPending, disabled: false, website: true, originalPageAvailable: true,
      theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
    }));
    expect(html).toContain(`role="alert">${t("en", "watch.mediaAccessDenied")}</p>`);
    expect(html.includes("#watch-a-webpage-video-together")).toBe(guide);
  });

  it("explains a peer decoder failure without suggesting a room connection fault", () => {
    setCopy({ lang: "en" });
    const player = { video: null, presentation: { kind: "external" }, media: {},
      blocked: false, error: "watch_media_decode_failed", mediaState: null } as unknown as WatchPlayer;
    const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: false, paused: true, label: "Video", presentation: "full", disabled: false, website: true, originalPageAvailable: true,
      theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
      receiving: { peerAvailable: true, mode: "peer", browserSource: true, onPeer: vi.fn(), onDirect: vi.fn() },
    }));
    expect(html).toContain("This browser couldn’t play the video."); expect(html).not.toContain("Check the room connection");
    expect(channelErrorPresentation("https://media.test/private?grant=secret", key => locales.en.copy[key]).message).not.toContain("secret");
  });

  it("distinguishes a missing peer route from waiting for a picture", () => {
    setCopy({ lang: "en" });
    const element = { ownerDocument: { fullscreenEnabled: false, pictureInPictureEnabled: false, visibilityState: "visible" } };
    const player = { video: element, presentation: { kind: "video", element }, media: {}, subscribeMedia: () => () => {},
      blocked: false, error: null, mediaState: null, waitingForPicture: true } as unknown as WatchPlayer;
    const render = (connecting: boolean) => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: false, paused: false, label: "Video", presentation: "full", disabled: false, website: true, originalPageAvailable: false,
      theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
      receiving: { peerAvailable: true, mode: "peer", browserSource: false, connecting, onPeer: vi.fn(), onDirect: vi.fn() },
    }));
    expect(render(true)).toContain("Waiting for a video connection.");
    // With a connection in place the wait is the ordinary one for a picture.
    expect(render(false)).not.toContain("Waiting for a video connection.");
    expect(render(false)).toContain(t("en", "watch.waiting"));
  });

  it("shows buffering in the original-page placeholder after an observed picture", () => {
    setCopy({ lang: "en" });
    const player = { video: null, presentation: { kind: "external" }, media: {},
      blocked: false, error: null, mediaState: null, waitingForPicture: true, buffering: true } as unknown as WatchPlayer;
    const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: false, paused: false, label: "Video", presentation: "full", disabled: false, website: true, originalPageAvailable: true,
      theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
    }));
    expect(html).toContain(t("en", "watch.buffering"));
  });

  it("offers peer reception only for an enabled source and a supported browser", () => {
    setCopy({ lang: "en" });
    const receiving = { peerAvailable: true, mode: "direct" as const, browserSource: true, onPeer: vi.fn(), onDirect: vi.fn() };
    const render = (patch = {}) => renderToStaticMarkup(createElement(WatchPeerAction, { receiving: { ...receiving, ...patch } }));
    expect(render()).toContain('aria-label="Receive from sharer"');
    expect(render({ peerAvailable: false })).toBe("");
    expect(render({ mode: "peer" })).toBe("");
    expect(render({ mode: "peer", failed: true })).toContain('aria-label="Retry"');
    expect(render({ mode: "peer", failed: true, peerAvailable: false })).toMatch(/<button\b[^>]*disabled/);
    expect(render({ peerUnavailable: "watch_peer_requires_secure_context" })).toContain("trusted HTTPS address");
    expect(render({ peerUnavailable: "watch_peer_requires_secure_context" })).not.toContain("<button");
  });

  it("lets a browser viewer retry a failed direct source in place", () => {
    setCopy({ lang: "en" });
    const player = { video: null, presentation: { kind: "embed" }, media: {}, error: "watch_media_unavailable" } as unknown as WatchPlayer;
    const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: false, paused: true, label: "Source", presentation: "full", disabled: false,
      website: false, originalPageAvailable: false, theaterMode: false, onToggleTheater: vi.fn(),
      onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
      receiving: { peerAvailable: false, mode: "direct", browserSource: true, failed: true,
        onPeer: vi.fn(), onDirect: vi.fn() },
    }));
    expect(html).toContain('aria-label="Retry"');
    expect(html).not.toContain('aria-label="Receive from sharer"');
  });

  it.each(["watch_source_inspection_unavailable", "watch_media_unavailable", "watch_media_unsupported"])(
    "keeps %s factual when this platform has no original-page capability", error => {
      setCopy({ lang: "en" });
      const player = { video: null, presentation: { kind: "embed" }, media: {}, error } as unknown as WatchPlayer;
      const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
        player, owned: false, paused: true, label: "Source", presentation: "full", disabled: false, website: true, originalPageAvailable: false,
        theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
      }));
      expect(html).toContain('role="alert"');
      expect(html).not.toMatch(/App|original webpage|sign-in|CORS|authentication/);
    });

  it("offers an already available peer source without also asking the viewer to connect App", () => {
    setCopy({ lang: "en" });
    const player = { video: null, presentation: { kind: "embed" }, media: {}, error: "watch_media_unavailable" } as unknown as WatchPlayer;
    const receiving = { peerAvailable: true, mode: "direct" as const, browserSource: true, failed: true, onPeer: vi.fn(), onDirect: vi.fn() };
    const render = (onAppWatch?: () => void) => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: false, paused: true, label: "Source", presentation: "full", disabled: false, website: true, originalPageAvailable: true,
      theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(), receiving, onAppWatch,
    }));
    expect(render()).toContain('aria-label="Receive from sharer"');
    expect(render()).not.toContain("Connect Piik App");
    expect(render(vi.fn())).toContain('aria-label="Open webpage and select video"');
  });

  it("an owner's failure returns to its retained provider instead of offering a viewer-only watch", () => {
    setCopy({ lang: "en" });
    const player = { video: null, presentation: { kind: "embed" }, media: { page: {} }, error: "watch_media_unavailable" } as unknown as WatchPlayer;
    const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned: true, paused: true, label: "Source", presentation: "full", disabled: false, website: true, originalPageAvailable: true,
      theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(), onAppWatch: vi.fn(),
    }));
    expect(html).toContain('aria-label="Return to playback window"');
    expect(html).not.toContain('aria-label="Open webpage and select video"');
    expect(html).not.toContain("Connect Piik App");
  });
  it("does not treat a metadata sample or a decoded but unpainted video as a visible picture", () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("document", { fullscreenEnabled: false });
    try {
      const render = (patch = {}) => {
        const player = { video: { readyState: 0, parentElement: null }, media: {}, mediaState: null, blocked: false, error: null, ...patch };
        Object.assign(player.video, { ownerDocument: document });
        return renderToStaticMarkup(createElement(ChannelWatchVideo, {
          player: Object.setPrototypeOf({ ...player, presentation: { kind: "video", element: player.video } }, WatchPlayer.prototype) as WatchPlayer,
          owned: false, paused: true, label: "Preparing", presentation: "full", disabled: false,
          website: false, originalPageAvailable: false, theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
        }));
      };
      expect(render()).toContain('role="status"');
      expect(render()).toContain("Preparing video");
      expect(render({ mediaState: { readyState: 4 } })).toContain("Preparing video");
      expect(render({ video: { readyState: 4, videoWidth: 640, parentElement: null } })).toContain("Preparing video");
      expect(render({ video: { readyState: 4, videoWidth: 640, parentElement: null }, hasPresentedFrame: true })).not.toContain("Preparing video");
      expect(render({ video: { readyState: 4, videoWidth: 0, parentElement: null } })).not.toContain("Preparing video");
      const frame = { video: { readyState: 2, videoWidth: 640, paused: true, parentElement: null }, hasPresentedFrame: true };
      expect(render(frame)).not.toContain('role="status">Ended<');
      expect(render({ ...frame, video: { ...frame.video, ended: true } })).toContain('role="status">Ended<');
      expect(render({ blocked: true })).not.toContain("Preparing video");
      expect(render({ error: "watch_media_failed" })).not.toContain("Preparing video");
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([true, false])("shows the independent webpage's real controls without a fake video (owner: %s)", owned => {
    setCopy({ lang: "en" });
    const player = { video: null, presentation: { kind: "external" }, media: {}, blocked: false, error: null,
      mediaState: { position: 42, duration: 240, paused: true, rate: 1.5, readyState: 4, ended: false, buffered: [[0, 60]] } } as unknown as WatchPlayer;
    const html = renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player, owned, paused: true, label: "video.example/watch/evening", presentation: "full", disabled: false,
      website: true, originalPageAvailable: true, theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
    }));
    // The window is the source of the sharer's watch, so the sharer is told what closing it does.
    expect(html).toContain(owned ? "Closing it ends Watch together" : "This video uses a separate webpage window");
    expect(html.includes("Closing it ends")).toBe(owned);
    expect(html).toContain('aria-label="Return to playback window"');
    expect(html).not.toContain("<video");
    expect(html).not.toContain('aria-label="Picture in picture"');
    expect(html).not.toContain('aria-label="Mute"');
    expect(html).toContain(`role="group" aria-label="${t("en", "playback.controls")}"`);
    expect(html.includes('aria-label="Playback for everyone"')).toBe(owned);
    expect(html.includes('aria-label="Playback progress for everyone"')).toBe(owned);
    expect(watchTimeReadout(html)).toBe("0:42 / 4:00");
    if (owned) expect(html).toMatch(/<input[^>]*type="range"[^>]*max="240"/);
    else {
      expect(html).toMatch(/<progress[^>]*max="240"[^>]*value="42"/);
      expect(html).not.toContain('type="range"');
    }
  });

  it("offers a viewer one action wherever a route exists, and the webpage only when it is the one way", () => {
    setCopy({ lang: "en" });
    const source: WatchStageSource = { kind: "watch", id: "activity", userId: "friend", name: "Bo", title: "video.example/watch/evening",
      roomName: "Friday", audience: [], owned: false, subscribed: false, paused: true, website: true, originalPageAvailable: true, browserSource: false,
      onJoin: vi.fn(), onLeave: vi.fn(), onStop: vi.fn(), onResume: vi.fn(), onPlayback: vi.fn(), onFocusWindow: vi.fn(), onAppWatch: vi.fn() };
    const render = (value: WatchStageSource) => renderToStaticMarkup(createElement(ChannelStage, { companion: "none", theaterMode: [false, vi.fn()], sources: [value], focusedId: null, canSubscribe: true,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn() }));
    expect(render(source)).toContain('aria-label="Open webpage and select video"');
    const browser = render({ ...source, browserSource: true });
    expect(browser).toContain('aria-label="Watch"');
    expect(browser).not.toContain(source.roomName);
    expect(browser.split('class="c3-monitor-offer-actions"')[1]).toContain(t("en", "host.paused"));
    expect(browser).not.toContain('aria-label="Open webpage and select video"');
    const offline = { ...source, browserSource: true, available: false };
    expect(render(offline)).toMatch(/<button[^>]*aria-label="Watch"[^>]*disabled/);
    for (const owned of [true, false]) {
      const label = t("en", owned ? "screen.stopSharing" : "screen.stopWatching", { title: source.title });
      const action = (state: Partial<WatchStageSource>) => render({ ...offline, owned, subscribed: !owned, ...state })
        .match(new RegExp('<button[^>]*aria-label="' + label + '"[^>]*>'))?.[0];
      expect(action({})).toBeDefined();
      expect(action({})).not.toContain("disabled");
      // A person can stop or leave while playback loads: only the stop or the leave itself disables its control.
      expect(action(owned ? { stopPending: true } : { leaving: true })).toContain("disabled");
      expect(action({ pending: true })).not.toContain("disabled");
    }
    expect(render({ ...source, subscribed: true, reactions: { revision: 1, counts: { heart: 2 } } }))
      .toContain('aria-label="React to this share"');
    const program = render({ ...source, onAppWatch: undefined, originalPageAvailable: false });
    expect(program).not.toContain("Connect Piik App");
    expect(program).not.toContain('aria-label="Open webpage and select video"');
    const disconnected = render({ ...source, onAppWatch: undefined });
    expect(disconnected).toContain(t("en", "watch.connectApp"));
    expect(disconnected).not.toContain('aria-label="Open webpage and select video"');
    const receiving = { peerAvailable: true, mode: "direct" as const, browserSource: false, onPeer: vi.fn(), onDirect: vi.fn() };
    const unsupported = { ...source, onAppWatch: undefined, originalPageAvailable: false, originalPageUnavailable: t("en", "watch.pageUnsupported") };
    expect(render(unsupported)).toContain(t("en", "watch.pageUnsupported"));
    expect(render(unsupported)).toContain("Piik App on a computer");
    expect(render(unsupported)).not.toContain("Connect Piik App");
    expect(render({ ...unsupported, browserSource: true })).not.toContain(t("en", "watch.pageUnsupported"));
    expect(render({ ...unsupported, receiving })).not.toContain(t("en", "watch.pageUnsupported"));
    for (const [lang, desktopPhrase] of [
      ["en", "Piik App on a computer"],
      ["zh", "电脑上的 Piik App"],
      ["zh-Hant", "電腦上的 Piik App"],
      ["ja", "パソコンの Piik App"],
      ["ko", "컴퓨터의 Piik App"],
    ] as const) {
      expect(t(lang, "watch.pageUnsupported"), lang).toContain(desktopPhrase);
    }
    const watchOfferTimeout = render({ ...source, browserSource: true, actionFailure: "request_timeout" });
    expect(watchOfferTimeout).toContain(t("en", "channel.error.watchRequestTimeout"));
    expect(watchOfferTimeout).not.toContain(t("en", "channel.error.requestTimeout"));
    const appAndForwarded = render({ ...source, receiving });
    expect(appAndForwarded).toContain('aria-label="Watch"');
    expect(appAndForwarded).not.toContain('aria-label="Receive from sharer"');
    expect(appAndForwarded).not.toContain('aria-label="Open webpage and select video"');
    const forwarded = render({ ...source, onAppWatch: undefined, receiving });
    expect(forwarded).toContain('aria-label="Watch"');
    expect(forwarded).not.toContain('aria-label="Receive from sharer"');
    expect(forwarded).not.toContain("Connect Piik App");
    expect(forwarded).not.toContain('aria-label="Open webpage and select video"');
    const directAndForwarded = render({ ...source, browserSource: true, receiving: { ...receiving, browserSource: true } });
    expect(directAndForwarded).toContain('aria-label="Watch"');
    expect(directAndForwarded).not.toContain('aria-label="Receive from sharer"');
    const insecure = render({ ...source, onAppWatch: undefined, receiving: { ...receiving, peerUnavailable: "watch_peer_requires_secure_context" } });
    expect(insecure).toContain(t("en", "watch.forward.secure"));
    expect(insecure).not.toContain('aria-label="Watch"');
    const dash = render({ ...source, onAppWatch: undefined, receiving: { ...receiving, peerUnavailable: "watch_media_unsupported" } });
    expect(dash).toContain(t("en", "watch.playbackUnsupported"));
    expect(dash).not.toContain("HTTPS");
  });
});

function renderAudience(people: AudiencePerson[], joined = false) {
  return renderToStaticMarkup(createElement(SourceAudience, { people, joined }));
}

function audienceGroups(html: string) {
  return Array.from(html.matchAll(/<section\b[^>]*><h3\b[^>]*><span data-viewing="[^"]+"><svg\b.*?<\/svg>([^<]+)<\/span> <span>(\d+)<\/span><\/h3>(.*?)<\/section>/gs),
    ([, heading, count, rows]) => [heading, Number(count), ...Array.from(rows.matchAll(/data-user-id="([^"]+)"/g), ([, id]) => id)]);
}

it("counts watch joins without claiming screen delivery readiness", () => {
  setCopy({ lang: "en" });
  const joined = renderAudience([{ userId: "idle", name: "Ada", state: "notWatching" }, { userId: "friend", name: "Bo", state: "joined" }], true);
  expect(joined).toContain('aria-label="1 watching together"');
  expect(joined).toContain("Joined this watch");
  expect(joined).not.toContain("Connecting");
  expect(joined).toContain(renderToStaticMarkup(createElement(Glyph, { name: "eye" })) + '<span aria-hidden="true">1</span>');
  expect(audienceGroups(joined)).toEqual([["Joined this watch", 1, "friend"], ["In the room, not watching", 1, "idle"]]);
  expect(joined).toContain(renderToStaticMarkup(createElement(Glyph, { name: "eye", size: 14 })) + "Joined this watch");
  expect(joined).not.toContain("lr-spin");
});

it("counts each watch viewer once across devices and lists waiting and failed viewers separately", () => {
  setCopy({ lang: "en" });
  const users = ["owner", "watching", "joined", "waiting", "failed"];
  const sessions = users.map(userId => ({ id: userId, userId, online: true, ...PRODUCT_VERSION }));
  sessions.push({ id: "second-device", userId: "watching", online: true, ...PRODUCT_VERSION });
  const state = snapshotSchema.parse({
    channel: { id: "site", name: "Site", icon: "couch", ownerId: "owner", roomCreationPolicy: "ordinary", askUnnamedMemberName: false,
      hostingMode: "lightweight", historyWindow: 1000, userCount: users.length, rooms: [{
        id: "room", name: "Room", icon: "couch", creatorId: "owner", access: "public", hidden: false, hasPassword: false, voiceBitrate: 64000,
        relayCapacity: 2, can: ["read"], available: true, reading: true, participantSessionIds: sessions.map(session => session.id),
        lastMessageSeq: 0, fileActivity: [], capabilities: { attachments: true },
      }] },
    users: users.map(id => ({ id, name: id, version: "a".repeat(64) })), sessions,
    publications: [], voice: [], subscriptions: [], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
    watchActivities: [{ id: "watch", roomId: "room", sessionId: "owner", userId: "owner", source: { kind: "website", url: "https://video.test/watch" },
      playback: { timeline: "media", position: 0, paused: false, rate: 1, anchorTime: 0 },
      viewers: [{ sessionId: "watching", state: "active" }, { sessionId: "second-device", state: "failed" },
        { sessionId: "joined", state: "joined" }, { sessionId: "waiting", state: "preparing" }, { sessionId: "failed", state: "failed" }] }],
  });
  const html = renderAudience(watchAudience(state, state.watchActivities[0]), true);
  expect(html).toContain('aria-label="2 watching together, 1 waiting, 1 can’t see it"');
  expect(audienceGroups(html)).toEqual([
    ["Video received", 1, "watching"], ["Waiting for video", 1, "waiting"],
    ["Video unavailable", 1, "failed"], ["Joined this watch", 1, "joined"],
  ]);
});

it("groups a screen's people in delivery order and says each state once, in its heading, with its glyph", () => {
  setCopy({ lang: "en" });
  const html = renderAudience([
    { userId: "idle", name: "Ada", state: "notWatching" }, { userId: "failed", name: "Bo", state: "failed" },
    { userId: "first", name: "Coco", state: "active" }, { userId: "pending", name: "Dora", state: "preparing" },
    { userId: "second", name: "Eli", state: "active" },
  ]);
  const buttons = html.match(/<button\b.*?<\/button>/gs) ?? [];
  expect(buttons).toHaveLength(1);
  const [trigger] = buttons;
  expect(trigger).toContain('aria-label="2 watching, 1 waiting, 1 can’t see it"');
  expect(trigger).toContain(renderToStaticMarkup(createElement(Glyph, { name: "eye" })) + '<span aria-hidden="true">2</span>');
  expect(trigger?.replace(/<[^>]+>/g, "")).toBe("211");
  expect(html.split('role="dialog"')[0]).toContain('role="tooltip"');
  expect(audienceGroups(html)).toEqual([
    ["Video received", 2, "first", "second"], ["Waiting for video", 1, "pending"],
    ["Video unavailable", 1, "failed"], ["In the room, not watching", 1, "idle"],
  ]);
  for (const [name, label] of [["eye", "Video received"], ["loader", "Waiting for video"],
    ["alert", "Video unavailable"], ["eyeOff", "In the room, not watching"]] as const) {
    const glyph = renderToStaticMarkup(createElement(Glyph, { name, size: 14, className: name === "loader" ? "lr-spin" : undefined }));
    expect(html).toContain(glyph + label);
    if (name === "loader" || name === "alert") expect(trigger).toContain(glyph + "1");
  }
});

it.each([
  ["en", "0 watching, 1 waiting", "0 watching, 1 can’t see it"],
  ["zh", "0 人在看、1 人在等", "0 人在看、1 人看不到"],
] as const)("names the watching count and only nonzero waiting or unavailable counts in %s", (lang, preparing, failed) => {
  setCopy({ lang });
  for (const [state, title] of [["preparing", preparing], ["failed", failed], ["active", t(lang, "screen.pictureReceivedCount", { count: "1" })]] as const) {
    const html = renderAudience([{ userId: "friend", name: "Bo", state }, { userId: "idle", name: "Ada", state: "notWatching" }]);
    const trigger = html.match(/<button\b.*?<\/button>/s)?.[0] ?? "";
    expect(trigger).toContain(`aria-label="${title}"`);
    expect(trigger.replace(/<[^>]+>/g, "")).toBe(state === "active" ? "1" : "01");
    expect(Array.from(trigger.matchAll(/data-viewing="([^"]+)"/g), ([, status]) => status)).toEqual(state === "active" ? [] : [state]);
    expect(audienceGroups(html)).toHaveLength(2);
  }
  const empty = renderAudience([]);
  expect(empty).toContain(`aria-label="${t(lang, "screen.pictureReceivedCount", { count: "0" })}"`);
  expect(empty).toContain(t(lang, "screen.noViewers"));
  expect(audienceGroups(empty)).toEqual([]);
});


it("keeps return-to-source reachable for a healthy main player only while it retains its Native page", () => {
  setCopy({ lang: "en" });
  vi.stubGlobal("document", { fullscreenEnabled: false });
  try {
    const video = { ownerDocument: document, readyState: 4, parentElement: null };
    const render = (owned: boolean, page?: object) => renderToStaticMarkup(createElement(ChannelWatchVideo, {
      player: { video, presentation: { kind: "video", element: video }, media: { page }, mediaState: {readyState:4}, blocked: false, error: null } as unknown as WatchPlayer,
      owned, paused: true, label: "Prepared source", presentation: "full", disabled: false, website: true, originalPageAvailable: true,
      theaterMode: false, onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
    }));
    expect(render(true, {})).toContain('aria-label="Return to opened webpage"');
    expect(render(true)).not.toContain('aria-label="Return to opened webpage"');
    expect(render(false, {})).not.toContain('aria-label="Return to opened webpage"');
  } finally { vi.unstubAllGlobals(); }
});


const comicOf = (kind: ComicKind) => renderToStaticMarkup(createElement(PictureComic, { kind }));
const comicsIn = (html: string) => html.split('class="c3-picture-comic"').length - 1;

it.each(["en", "zh"] as const)("renders every watched-screen preview in its tile's status region in %s", lang => {
  setCopy({ lang });
  try {
    for (const [sample, english, chinese, comic] of [
      ["requesting", "Connecting…", "正在连接画面", "signal-connecting"],
      ["no-route", "Connecting…", "正在连接画面", "signal-connecting"],
      ["connecting", "Connecting to Bo", "正在连接 Bo", "connecting-p2p"],
      ["connecting&picture-peer=friend", "Connecting through Dora", "正在通过 Dora 连接", "connecting-p2p"],
      ["connecting&picture-peer=site", "Connecting through the server", "正在通过服务器连接", "connecting-sfu"],
      ["connected", "From Bo. Waiting for video…", "来自 Bo，正在等待画面", "connecting-p2p"],
      ["connected&picture-peer=friend", "Forwarded by Dora. Waiting for video…", "由 Dora 转发，正在等待画面", "connecting-p2p"],
      ["connected&picture-peer=site", "Server forwarding. Waiting for video…", "服务器转发，正在等待画面", "connecting-sfu"],
      ["slow", "From Bo. Waiting for video…", "来自 Bo，正在等待画面", "connecting-p2p"],
      ["failed", "No video yet.", "暂未收到画面。", "route-failed"],
      ["recovering", "No video yet.", "暂未收到画面。", "recovering"],
    ] as const) {
      vi.stubGlobal("location", new URL(`https://room.test/?screens=1&picture=${sample}`));
      const html = renderToStaticMarkup(createElement(ChannelRoomPreview));
      const tile = html.match(/<article\b[^>]*data-publication-id="sample-screen-0"[^>]*>([\s\S]*?)<footer>/)?.[1];
      const status = tile?.match(/<span\b[^>]*\brole="status">([\s\S]*?)<\/span>/)?.[1];
      expect(status, sample).toContain(lang === "zh" ? chinese : english);
      // A wait that may still turn slow keeps the slow line's place hidden; the line shows once it is slow.
      expect(status!.includes(`<small>${t(lang, "screen.stage.slow")}`)).toBe(sample === "slow");
      expect(status!.includes('<small data-later="true" aria-hidden="true">')).toBe(sample !== "slow" && sample !== "failed" && sample !== "recovering");
      expect(status).not.toContain("-session");
      // One drawing, of this state, before the glyph it stands in for.
      expect(comicsIn(tile!), sample).toBe(comic ? 1 : 0);
      if (comic) expect(tile, sample).toContain(comicOf(comic) + "<s");
    }
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  { step: "routing", deliveryFailed: false, paused: false, label: "screen.connectingPicture", comic: "signal-connecting", failure: false },
  { step: "connecting", deliveryFailed: false, paused: false, label: "screen.connectingPicture", comic: undefined, failure: false },
  // Between attempts a failed delivery is a failure; while the room connects a new route it is recovering.
  { step: "routing", deliveryFailed: true, paused: false, label: "screen.deliveryRetry", comic: "route-failed", failure: true },
  { step: "connecting", deliveryFailed: true, paused: false, label: "screen.deliveryRetry", comic: "recovering", failure: false },
  { step: "routing", deliveryFailed: true, paused: true, label: "host.pauseNotice", comic: "host-paused", failure: false },
] as const)("shows $label and the $comic drawing for a subscribed screen without a playable stream", ({ step, deliveryFailed, paused, label, comic, failure }) => {
  setCopy({ lang: "en" });
  const html = renderToStaticMarkup(createElement(ChannelStage, { companion: "none", theaterMode: [false, vi.fn()],
    sources: [{ kind: "screen", id: "picture", userId: "friend", name: "Friend", roomName: "Room",
      source: { kind: "screen", name: "Owned picture" }, title: null, owned: false, localSource: false,
      subscribed: true, paused, audience: [], stage: { step }, deliveryFailed }],
    focusedId: null, canSubscribe: true, onFocus() {}, onWatch() {}, onUnwatch() {}, onRetryPicture() {}, async onPause() {}, onStop() {},
    onPlaybackSettings() {}, onInputPolicy: async () => {}, onInputDecide: async () => {}, onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
  }));
  expect(html).toContain('data-publication-id="picture"');
  expect(html.includes('data-failed="true"')).toBe(failure);
  // The glyph a small box shows in place of the drawing says the same.
  expect(html.includes(renderToStaticMarkup(createElement(Glyph, { name: "x", size: 24 })))).toBe(failure);
  expect(html).toContain(t("en", label));
  expect(comicsIn(html)).toBe(comic ? 1 : 0);
  if (comic) expect(html).toContain(comicOf(comic));
  expect(html.includes('aria-label="' + t("en", "screen.retryPicture") + '"')).toBe(!paused && (deliveryFailed || step !== "routing"));
  expect(html).not.toContain(t("en", "channel.previewPage.reconnecting"));
});

it("shows a cancellable preparation in an otherwise empty picture stage", () => {
  setCopy({ lang: "en" });
  const html = renderToStaticMarkup(createElement(ChannelStage, { companion: "none", theaterMode: [false, vi.fn()],
    sources: [], preparations: [{ key: "selection", phase: "preparing", onCancel() {} }],
    focusedId: null, canSubscribe: true, onFocus() {}, onWatch() {}, onUnwatch() {}, async onPause() {}, onStop() {},
    onPlaybackSettings() {}, onInputPolicy: async () => {}, onInputDecide: async () => {}, onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
  }));
  expect(html).toContain(t("en", "host.capture.preparingPicture"));
  expect(html).toContain('aria-label="' + t("en", "host.capture.cancelPreparation") + '"');
  expect(html).not.toContain(t("en", "host.capture.cancelPreparationHint"));
});

it("draws an ended share in the place its picture had", () => {
  setCopy({ lang: "en" });
  const html = renderToStaticMarkup(createElement(ChannelStage, { companion: "none", theaterMode: [false, vi.fn()],
    sources: [{ kind: "waiting", id: "picture", userId: "friend", name: "Friend", title: "Owned picture", roomName: "Room", onClose() {} }],
    focusedId: null, canSubscribe: true, onFocus() {}, onWatch() {}, onUnwatch() {}, async onPause() {}, onStop() {},
    onPlaybackSettings() {}, onInputPolicy: async () => {}, onInputDecide: async () => {}, onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
  }));
  expect(html).toContain(t("en", "screen.namedShareEnded", { name: "Friend", title: "Owned picture" }));
  expect(comicsIn(html)).toBe(1);
  expect(html).toContain(comicOf("share-ended"));
});

it.each([true, false])("a picture retry is offered only while its room can be reached (available=%s)", available => {
  setCopy({ lang: "en" });
  const html = renderToStaticMarkup(createElement(ChannelStage, { companion: "none", theaterMode: [false, vi.fn()],
    sources: [{ kind: "screen", id: "picture", userId: "friend", name: "Friend", roomName: "Room",
      source: { kind: "screen", name: "Owned picture" }, title: null, owned: false, localSource: false,
      subscribed: true, paused: false, audience: [], deliveryFailed: true, available }],
    focusedId: null, canSubscribe: true, onFocus() {}, onWatch() {}, onUnwatch() {}, onRetryPicture() {}, async onPause() {}, onStop() {},
    onPlaybackSettings() {}, onInputPolicy: async () => {}, onInputDecide: async () => {}, onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
  }));
  const retry = html.match(new RegExp("<button[^>]*aria-label=\"" + t("en", "screen.retryPicture") + "\"[^>]*>"))?.[0];
  expect(retry).toBeDefined();
  expect(/\sdisabled(=|\s|>)|aria-disabled="true"/.test(retry!)).toBe(!available);
});

it("offers picture help and stopping, but no retry, while a watched screen waits for an input", () => {
  setCopy({ lang: "en" });
  const render = (step: "routing" | "connecting", since?: number) => renderToStaticMarkup(createElement(ChannelStage, { companion: "none", theaterMode: [false, vi.fn()],
    sources: [{ kind: "screen", id: "picture", userId: "friend", name: "Friend", roomName: "Room",
      source: { kind: "screen", name: null }, title: null, owned: false, localSource: false,
      subscribed: true, paused: false, audience: [], stage: { step, since }, deliveryFailed: false }],
    focusedId: null, canSubscribe: true, onFocus() {}, onWatch() {}, onUnwatch() {}, onRetryPicture() {}, async onPause() {}, onStop() {},
    onPlaybackSettings() {}, onInputPolicy: async () => {}, onInputDecide: async () => {}, onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
  }));
  const waiting = render("routing");
  expect(waiting).toContain(t("en", "screen.connectingPicture"));
  expect(waiting).not.toContain('data-failed="true"');
  expect(waiting).toContain('aria-label="' + t("en", "screen.pictureHelp") + '"');
  expect(waiting).not.toContain('aria-label="' + t("en", "screen.retryPicture") + '"');
  expect(waiting).toContain('aria-label="Stop watching Shared screen"');
  const connecting = render("connecting");
  expect(connecting).toContain(t("en", "screen.connectingPicture"));
  expect(connecting).not.toContain(t("en", "screen.waitingPicture"));
  // The question is asked only once a wait has run long: a short wait keeps its quiet help, or only holds the
  // question's place, hidden and inert, so its arrival moves nothing.
  const asked = 'aria-label="' + t("en", "screen.troubleConnecting") + '"';
  expect(waiting).not.toContain(asked);
  expect(connecting).not.toContain('aria-label="' + t("en", "screen.pictureHelp") + '"');
  expect(connecting).toMatch(/<span class="c3-wait-help" data-later="true" inert="">(?:(?!<\/span>).)*aria-label="No video\?"/s);
  const long = performance.now() - LONG_WAIT_MS;
  expect(render("routing", long)).toContain(asked);
  expect(render("connecting", long)).toContain(asked);
  expect(render("connecting", long)).not.toContain("data-later");
});
