import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { playbackErrorFields, playbackFailure } from "../src/client/media/viewer-playback.ts";
import { ChannelVideo, PictureComic } from "../src/client/channel/components/ChannelMedia";
import { ChannelWatchVideo } from "../src/client/channel/components/ChannelWatchVideo";
import type { WatchPlayer } from "../src/client/channel/watch-playback";
import type { ComicKind } from "../src/client/components/living/Comic";
import { ChannelStage, type ChannelStageProps } from "../src/client/channel/components/ChannelStage";
import { PlaybackSettings } from "../src/client/components/living/PlaybackSettings";
import { setCopy } from "../src/client/ui/copy";
import { en } from "../src/client/locales/en";
import { useHostPreviewPlayback } from "../src/client/components/living/use-host-preview-playback";

const previewHooks = vi.hoisted(() => ({ active: false, cleanup: [] as (() => void)[], setState: vi.fn() }));
vi.mock("../src/client/components/living/HostRemoteControl", () => ({
  HostRemoteControl: () => createElement("button", { id: "input-permission" }),
}));

vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react,
    useRef: (value: unknown) => previewHooks.active ? { current: value } : react.useRef(value),
    useState: (value: unknown) => previewHooks.active ? [value, previewHooks.setState] : react.useState(value),
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      if (!previewHooks.active) return react.useEffect(effect, deps);
      const cleanup = effect();
      if (cleanup) previewHooks.cleanup.push(cleanup);
    },
  };
});

describe("Viewer playback binding", () => {
  it("refreshes watch fullscreen on WebKit presentation mode changes alone", () => {
    const page = new EventTarget();
    const video = Object.assign(new EventTarget(), { ownerDocument: page, setAttribute() {}, readyState: 2,
      webkitEnterFullscreen() {}, webkitPresentationMode: "inline" });
    const player = { video, presentation: { kind: "video", element: video }, media: {} } as unknown as WatchPlayer;
    vi.stubGlobal("document", page);
    previewHooks.active = true;
    try {
      renderToStaticMarkup(createElement(ChannelWatchVideo, { player, owned: false, paused: true, label: "Video", presentation: "full",
        theaterMode: false, disabled: false, website: false, originalPageAvailable: false,
        onToggleTheater: vi.fn(), onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn() }));
      for (const [mode, active] of [["fullscreen", true], ["inline", false]] as const) {
        video.webkitPresentationMode = mode;
        previewHooks.setState.mockClear();
        video.dispatchEvent(new Event("webkitpresentationmodechanged"));
        expect(previewHooks.setState).toHaveBeenCalledWith(expect.objectContaining({ active, nativeActive: active }));
      }
    } finally {
      for (const cleanup of previewHooks.cleanup.splice(0).reverse()) cleanup();
      previewHooks.active = false;
      vi.unstubAllGlobals();
    }
    previewHooks.setState.mockClear();
    video.dispatchEvent(new Event("webkitpresentationmodechanged"));
    expect(previewHooks.setState).not.toHaveBeenCalled();
  });

  it("distinguishes canceled playback from autoplay denial and actual failures", () => {
    expect(playbackFailure(new DOMException("Paused", "AbortError"))).toBeNull();
    expect(playbackFailure({ name: "AbortError" })).toBeNull();
    expect(playbackFailure(new DOMException("Blocked", "NotAllowedError"))).toBe("autoplay-blocked");
    expect(playbackFailure(new DOMException("Unsupported", "NotSupportedError"))).toBe("playback-failed");
    expect(playbackFailure(new Error("decode failed"))).toBe("playback-failed");
    expect(playbackFailure(null)).toBe("playback-failed");
    const privateText = "https://private.example/stream?token=secret";
    const elementError = { code: 3, message: privateText } as MediaError;
    expect(playbackErrorFields(elementError, elementError)).toEqual({ mediaErrorCode: 3 });
    expect(playbackErrorFields(new DOMException(privateText, "NotSupportedError"), null)).toEqual({ exceptionName: "NotSupportedError" });
    expect(playbackErrorFields(new DOMException(privateText, "PrivateCustomerIdentifierError"), null)).toEqual({ exceptionName: "DOMException" });
    expect(playbackErrorFields(new Error(privateText), null)).toEqual({});
  });

});

describe("Playback audio controls", () => {
  it("retires local share settings when the room hides its retained screen", () => {
    const source: ChannelStageProps["sources"][number] = {
      kind: "screen", id: "screen", userId: "self", name: "Me", roomName: "Room",
      source: { kind: "screen", name: "Own screen" }, title: null, owned: true, audience: [], subscribed: true,
      localSource: true, paused: false, stream: {} as MediaStream, shareControls: () => createElement("button", { id: "share-settings" }),
      remoteControl: { mode: "ask", platform: "windows", canSetStopShortcut: false, requests: [] },
    };
    const render = (hidden: boolean) => renderToStaticMarkup(createElement(ChannelStage, {
      companion: "none", theaterMode: [false, vi.fn()], sources: [{ ...source, hidden }], focusedId: null, canSubscribe: true,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
    }));
    expect(render(false)).toContain('id="share-settings"');
    const background = render(true);
    expect(background).not.toContain('id="share-settings"');
    expect(background).toContain('id="input-permission"');
    expect(background).toContain('data-publication-id="screen"');
    expect(background).toContain("<video");
  });

  it("keeps source sound in publishing controls and allows immediate mute while capture is busy", () => {
    setCopy({ lang: "zh" });
    const stream = { id: "mixed", getAudioTracks: () => [{ kind: "audio", readyState: "live" }] } as unknown as MediaStream;
    const sourceAudio = { hasAudio: false, available: false, level: 1, muted: false, busy: false, canMute: true, onChange: vi.fn() };
    const source = { kind: "screen" as const, id: "screen", userId: "self", name: "Me", roomName: "Room", source: { kind: "screen" as const, name: "Own screen" },
      title: null, owned: true, localSource: true, audience: [], subscribed: true, paused: false, stream };
    const render = (sound = sourceAudio) => renderToStaticMarkup(createElement(ChannelStage, { companion: "none", theaterMode: [false, vi.fn()],
      sources: [{ ...source, sourceAudio: sound }], focusedId: null, canSubscribe: true,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
    }));
    const html = render();
    expect(html).toContain('aria-label="Own screen的分享控制"');
    expect(html.split("<footer>")[0]).not.toContain("所有观众");
    expect(html).not.toContain('c3-mini-volume');
    expect(html.match(/<button\b[^>]*aria-label="这个分享没有声音"[^>]*>/)?.[0]).toContain("disabled");

    const live = { ...sourceAudio, hasAudio: true, available: true };
    const silent = render({ ...live, muted: true, level: 0 });
    const silentRange = silent.match(/<input\b[^>]*type="range"[^>]*>/)![0];
    expect(silentRange).not.toContain("disabled");
    expect(silentRange).toContain('aria-valuetext="0%"');
    expect(silent).toContain('aria-label="恢复所有观众的分享声音"');
    const busy = render({ ...live, busy: true });
    expect(busy.match(/<button\b[^>]*aria-label="关闭所有观众的分享声音"[^>]*>/)?.[0]).not.toContain("disabled");
    const pendingUnmute = render({ ...live, busy: true, muted: true });
    expect(pendingUnmute.match(/<button\b[^>]*aria-label="恢复所有观众的分享声音"[^>]*>/)?.[0]).toContain("disabled");
  });
});

describe("Local source playback", () => {
  it.each([
    { owned: false, localSource: true },
    { owned: true, localSource: true },
    { owned: false, localSource: false },
  ])("keeps native sound controls scoped to local capture ($owned/$localSource)", ({ owned, localSource }) => {
    const view = Object.assign(new EventTarget(), { piikNativeActive: true });
    const owner = Object.assign(new EventTarget(), {
      defaultView: view, visibilityState: "visible", hasFocus: () => true,
      pictureInPictureElement: null as unknown,
    });
    const video = Object.assign(new EventTarget(), {
      ownerDocument: owner, muted: false, paused: false,
      pause: vi.fn(() => { video.paused = true; video.dispatchEvent(new Event("pause")); }),
      play: vi.fn(async () => { video.paused = false; video.dispatchEvent(new Event("play")); }),
    });
    previewHooks.active = true;
    try {
      useHostPreviewPlayback({ current: video as unknown as HTMLVideoElement }, owned ? {} as MediaStream : null, true, localSource);
      video.muted = false;
      video.dispatchEvent(new Event("volumechange"));
      expect(video.muted).toBe(localSource);
      expect(video.pause).toHaveBeenCalledTimes(0);
      view.piikNativeActive = false;
      view.dispatchEvent(new Event("piik-window-activity"));
      expect(video.pause).toHaveBeenCalledTimes(owned ? 1 : 0);
      if (owned) expect(previewHooks.setState).toHaveBeenLastCalledWith(true);
      view.piikNativeActive = true;
      view.dispatchEvent(new Event("piik-window-activity"));
      expect(video.play).toHaveBeenCalledTimes(owned ? 1 : 0);
      owner.visibilityState = "hidden";
      owner.dispatchEvent(new Event("visibilitychange"));
      expect(video.pause).toHaveBeenCalledTimes(owned ? 2 : 0);

      // Native PiP keeps an owned preview playing while its page is hidden.
      owner.pictureInPictureElement = video;
      video.dispatchEvent(new Event("enterpictureinpicture"));
      view.piikNativeActive = false;
      view.dispatchEvent(new Event("piik-window-activity"));
      expect(video.play).toHaveBeenCalledTimes(owned ? 2 : 0);
      expect(video.paused).toBe(false);
      if (owned) {
        expect(previewHooks.setState).toHaveBeenLastCalledWith(false);
        // The native pause event is queued after paused changes synchronously.
        video.pause.mockImplementationOnce(() => { video.paused = true; });
        video.pause();
        owner.pictureInPictureElement = null;
        video.dispatchEvent(new Event("leavepictureinpicture"));
        expect(previewHooks.setState).toHaveBeenLastCalledWith(false);
        video.dispatchEvent(new Event("pause"));
        expect(previewHooks.setState).toHaveBeenLastCalledWith(false);
        view.piikNativeActive = true;
        owner.visibilityState = "visible";
        owner.dispatchEvent(new Event("visibilitychange"));
        expect(video.paused).toBe(true);
        expect(previewHooks.setState).toHaveBeenLastCalledWith(false);
      }
      video.muted = false;
      video.dispatchEvent(new Event("volumechange"));
      expect(video.muted).toBe(localSource);
    } finally {
      for (const cleanup of previewHooks.cleanup.splice(0).reverse()) cleanup();
      previewHooks.active = false;
    }
    // A retired element must not keep the local-source sound restriction.
    video.muted = false;
    video.dispatchEvent(new Event("volumechange"));
    expect(video.muted).toBe(false);
  });

  it("keeps owned=false/localSource=true silent and a remote same-user source unowned", () => {
    setCopy({ lang: "en" });
    const stream = { id: "same-machine", getAudioTracks: () => [{ readyState: "live" }] } as unknown as MediaStream;
    const html = renderToStaticMarkup(createElement(ChannelVideo, {
      stream, owned: false, localSource: true, label: "Local source", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
    }));
    expect(html).toContain("<video");
    expect(html).not.toContain('c3-mini-volume');
    expect(html).not.toContain(en["playback.noAudio"]);
    const source = { kind: "screen" as const, id: "screen", userId: "self", name: "Me", roomName: "Room", source: { kind: "screen" as const, name: null },
      title: null, owned: false, localSource: true, audience: [], subscribed: true, paused: false, stream };
    const props: ChannelStageProps = { companion: "none", theaterMode: [false, vi.fn()], sources: [source], focusedId: null, canSubscribe: true,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn() };
    const local = renderToStaticMarkup(createElement(ChannelStage, props));
    expect(local).toContain('aria-label="Shared screen / Me / Room / Local preview"');
    expect(local).toContain('aria-label="Stop watching Shared screen"');
    expect(local).not.toContain('aria-label="Stop sharing');
    const remote = renderToStaticMarkup(createElement(ChannelStage, { ...props, sources: [{ ...source, localSource: false }] }));
    expect(remote).not.toContain("Local preview");
    expect(remote).toContain('c3-mini-volume');
    expect(remote).toContain('aria-label="Stop watching Shared screen"');
  });
});

const comicOf = (kind: ComicKind) => renderToStaticMarkup(createElement(PictureComic, { kind }));

// The help entry under either of its names: quiet in a wait, a question once the picture failed.
const helpEntry = /aria-label="(Video help|No video\?)"/;

describe("Screen delivery result", () => {
  it("shows the watch failure without replacing an existing picture or changing its controls", () => {
    setCopy({ lang: "en" });
    const source = { kind: "screen" as const, audience: [], id: "screen", userId: "friend", name: "Friend", roomName: "Room", source: { kind: "screen" as const, name: null }, title: null, owned: false, localSource: false,
      subscribed: true, paused: false, deliveryFailed: true };
    const props: ChannelStageProps = { companion: "none", theaterMode: [false, vi.fn()], sources: [source], focusedId: null, canSubscribe: true,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn() };
    const failed = renderToStaticMarkup(createElement(ChannelStage, props));
    expect(failed).toContain(en["screen.deliveryRetry"]);
    expect(failed).toContain('aria-label="No video?"');
    expect(failed).not.toContain(en["screen.connectingPicture"]);
    expect(failed).toContain('aria-label="Stop watching Shared screen"');

    for (const [playbackError, copy] of [[3, en["screen.decodeFailed"]], [4, en["screen.unplayable"]]] as const) {
      const result = renderToStaticMarkup(createElement(ChannelStage, { ...props, onRetryPicture: vi.fn(),
        sources: [{ ...source, stage: { step: "routing" }, deliveryFailed: false, playbackError }] }));
      expect(result).toContain(copy);
      expect(result).toContain('aria-label="Reconnect video"');
      expect(result).toContain('aria-label="No video?"');
      expect(result).not.toContain(en["screen.deliveryRetry"]);
      expect(result).toContain(comicOf("playback-failed"));
    }

    const stream = { id: "retained", getAudioTracks: () => [] } as unknown as MediaStream;
    const retained = renderToStaticMarkup(createElement(ChannelStage, { ...props, sources: [{ ...source, stream }] }));
    expect(retained).toContain("<video");
    expect(retained).not.toContain(en["screen.deliveryRetry"]);
    expect(retained).toContain('aria-label="Stop watching Shared screen"');
    const paused = renderToStaticMarkup(createElement(ChannelStage, { ...props, sources: [{ ...source, paused: true }] }));
    expect(paused).not.toContain(en["screen.deliveryRetry"]);
    expect(paused).not.toMatch(helpEntry);
    const pausedWithStream = renderToStaticMarkup(createElement(ChannelStage, { ...props, sources: [{ ...source, stream, paused: true }] }));
    expect(pausedWithStream).toContain(en["host.pauseNotice"]);
    expect(pausedWithStream).not.toContain(en["screen.waitingPicture"]);
    expect(pausedWithStream).toContain("<video");
    // A mounted stream still needs its first presented frame.
    expect(pausedWithStream).toContain(comicOf("host-paused"));
    expect(retained).not.toContain(en["host.pauseNotice"]);

    const reconnecting = renderToStaticMarkup(createElement(ChannelStage, { ...props, canSubscribe: false }));
    expect(reconnecting).not.toMatch(helpEntry);
    const retrying = renderToStaticMarkup(createElement(ChannelStage, { ...props, sources: [{ ...source, pending: true }] }));
    expect(retrying).not.toMatch(helpEntry);
  });
});

describe("Picture surface between flows", () => {
  const stream = (id: string) => ({ id, getAudioTracks: () => [] }) as unknown as MediaStream;
  const incumbent = { flowId: "incumbent", stream: stream("incumbent"), selected: true, switchReady: false };
  const candidate = { flowId: "candidate", stream: stream("candidate"), selected: false, switchReady: false };
  const source = { kind: "screen" as const, audience: [], id: "screen", userId: "friend", name: "Friend", roomName: "Room",
    source: { kind: "screen" as const, name: null }, title: null, owned: false, localSource: false, subscribed: true, paused: false, stage: { step: "routing" as const } };
  const renderStage = (sources: ChannelStageProps["sources"]) => renderToStaticMarkup(createElement(ChannelStage, {
    companion: "none", theaterMode: [false, vi.fn()], sources, focusedId: null, canSubscribe: true,
    onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onRetryPicture: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
    onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
  }));

  const render = (patch: Partial<ChannelStageProps["sources"][number]>) => renderStage([{ ...source, ...patch } as ChannelStageProps["sources"][number]]);

  it("keeps only the shared pause action on the owner's picture", () => {
    setCopy({ lang: "en" });
    const picture = render({ owned: true, localSource: true, stream: stream("preview") });
    // Pause keeps its name and stands just before Stop, which alone keeps words.
    const pause = picture.indexOf('aria-label="Pause sharing" aria-pressed="false"');
    expect(pause).toBeGreaterThan(-1);
    expect(picture.indexOf(">Stop sharing<")).toBeGreaterThan(pause);
    expect(picture).not.toContain(">Pause sharing<");
    expect(picture).not.toContain('aria-label="Play on this device"');
    expect(render({ owned: true, paused: true })).toContain('aria-label="Pause sharing" aria-pressed="true"');
    expect(render({ stream: stream("remote") })).toContain('aria-label="Play on this device"');
  });

  it("promotes both Watch offers until a remote subscription is active in this room", () => {
    const screen = { ...source, id: "offer", subscribed: false };
    const watch = { ...screen, kind: "watch" as const, id: "movie", title: "Movie", website: false, browserSource: true,
      originalPageAvailable: false, onFocusWindow: vi.fn(), onJoin: vi.fn(), onLeave: vi.fn(), onStop: vi.fn(), onResume: vi.fn(), onPlayback: vi.fn() };
    const offers = (...others: ChannelStageProps["sources"]) => renderStage([screen, watch, ...others]).split('class="c3-monitor-offers"')[1];
    expect(offers({ ...source, owned: true }, { ...source, id: "other", hidden: true },
      { ...source, kind: "waiting", id: "ended", title: "Ended", onClose: vi.fn() }).match(/is-primary/g)).toHaveLength(2);
    for (const playing of [source, { ...watch, id: "playing", subscribed: true }]) {
      const html = offers(playing);
      expect(html.match(/aria-label="Watch"/g)).toHaveLength(2);
      expect(html).not.toContain("is-primary");
    }
  });

  it("keeps the surface and its candidate while no flow is selected", () => {
    setCopy({ lang: "en" });
    const steps = [
      { stream: incumbent.stream, inputs: [incumbent, candidate], stage: { step: "connected" as const } },
      { stream: undefined, inputs: [candidate] },
      { stream: candidate.stream, inputs: [{ ...candidate, selected: true }], stage: { step: "connected" as const } },
    ];
    for (const step of steps) {
      const html = render(step);
      expect(html).toMatch(/<video[^>]*data-flow-id="candidate"/);
      expect(html).not.toContain('class="c3-monitor-wait"');
      expect(html).toContain('aria-label="Stop watching Shared screen"');
    }
    // Mounted without a selection, the candidate prepares unseen behind the surface's own status.
    const unselected = render(steps[1]);
    expect(unselected).toMatch(/<video[^>]*data-selected="false"/);
    expect(unselected).not.toMatch(/<video[^>]*data-selected="true"/);
    expect(unselected).toContain(en["screen.connectingPicture"]);
    expect(unselected).toContain(comicOf("signal-connecting"));
    const selected = render(steps[2]);
    expect(selected).toContain(en["screen.stage.connected"]);
    expect(selected).not.toContain(en["screen.connectingPicture"]);
    expect(selected).not.toContain("c3-picture-comic");
    const decoded = render({ ...steps[2], stage: { step: "ready" } });
    expect(decoded).toContain("<video");
    expect(decoded).toContain(en["screen.waitingPicture"]);
    expect(decoded).not.toContain("c3-picture-comic");
  });

  it("releases the surface when the candidate's picture is unwatched and keeps the waiting states without any input", () => {
    setCopy({ lang: "en" });
    const unwatched = render({ subscribed: false, inputs: [candidate] });
    expect(unwatched).not.toContain("<video");
    expect(unwatched).toContain('class="c3-monitor-offer"');
    for (const inputs of [undefined, []]) {
      const waiting = render({ inputs });
      expect(waiting).not.toContain("<video");
      expect(waiting).toContain(en["screen.connectingPicture"]);
    }
    const failed = render({ inputs: [], stage: undefined, deliveryFailed: true });
    expect(failed).toContain(en["screen.deliveryRetry"]);
    expect(failed).toContain('aria-label="Reconnect video"');
  });

  it("keeps the glyph alone where the picture box is a thumbnail", () => {
    setCopy({ lang: "en" });
    const other = { ...source, id: "other", stage: { step: "connecting" as const, peer: { name: "Friend", sharer: true } } };
    const html = renderToStaticMarkup(createElement(ChannelStage, {
      companion: "none", theaterMode: [false, vi.fn()], sources: [source, other] as ChannelStageProps["sources"], focusedId: "other", canSubscribe: true,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onRetryPicture: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
    }));
    expect(html).toContain(en["screen.connectingPicture"]);
    expect(html).toContain(comicOf("connecting-p2p"));
  });
});

it("keeps the global buffer editor out of an individual player's initial controls", () => {
  setCopy({ lang: "en" });
  const stream = { id: "buffer-ui", getAudioTracks: () => [] } as unknown as MediaStream;
  const props = { stream, owned: false, localSource: false, label: "Screen", theaterMode: false, onToggleTheater: vi.fn(),
    onPlaybackSettings: vi.fn() };
  const remote = renderToStaticMarkup(createElement(ChannelVideo, props));
  expect(remote).toContain('aria-label="Playback settings"');
  expect(remote).not.toContain('aria-label="Playback buffering"');
});

it("offers room connection details even when the picture cannot be retried", () => {
  setCopy({ lang: "en" });
  const render = (onOpenConnections?: () => void) => renderToStaticMarkup(createElement(PlaybackSettings, { reconnect: null, onOpenConnections }));
  expect(render(vi.fn())).toContain('aria-label="Connection details"');
  expect(render()).not.toContain("Connection details");
});

it("shows the manual buffer target and browser limitations in playback settings", () => {
  setCopy({ lang: "en" });
  const buffering = { target: 725, status: "unsupported" as const, onChange: vi.fn() };
  const remote = renderToStaticMarkup(createElement(PlaybackSettings, { buffering, reconnect: null }));
  expect(remote).toContain('aria-label="Playback buffering"');
  expect(remote).toContain('name="screen-buffer-target"');
  expect(remote).toContain('max="4000"');
  expect(remote).toContain('value="725"');
  expect(remote).toContain("This browser can’t set the playback buffer target.");
  expect(remote).toContain('aria-label="Increase playback buffering"');
  expect(remote).toContain("Total buffer target");
  expect(remote).toContain(en["playback.bufferHint"]);
  const automatic = renderToStaticMarkup(createElement(PlaybackSettings, { buffering: { ...buffering, target: null }, reconnect: null }));
  expect(automatic).not.toContain('name="screen-buffer-target"');
});
