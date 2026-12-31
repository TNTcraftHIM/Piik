import { afterEach, expect, test, vi } from "vitest";
import { HTMLVideoMedia } from "../src/client/channel/watch-media";
import { WatchDashMedia } from "../src/client/channel/watch-dash-media";
import { PageSuppliedMedia } from "../src/client/channel/watch-page-media";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { AppPage } from "../src/client/channel/app-link";
import * as watchResource from "../src/client/channel/watch-resource";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test("audio choices disclose display metadata only and a stale invalid choice does not change the player", () => {
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, pause() {}, load() {}, removeAttribute() {}, remove() {} });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://fixture.test/video", "file");
  const hls = { audioTracks: [{ name: "English", lang: "en", channels: "2", url: "https://private.test/audio?grant=secret", groupId: "changing-group" }], audioTrack: 0, setAudioOption: vi.fn(), destroy: vi.fn() };
  (media as unknown as { hls: typeof hls }).hls = hls;
  expect(media.audioTracks()).toEqual([{ id: 0, name: "English", language: "en", channels: "2", selected: true }]);
  media.selectAudioTrack(1); media.selectAudioTrack(-1); media.selectAudioTrack(0.5);
  expect(hls.audioTrack).toBe(0);
  expect(hls.setAudioOption).not.toHaveBeenCalled();
  media.selectAudioTrack(0);
  expect(hls.setAudioOption).toHaveBeenCalledExactlyOnceWith({ name: "English", lang: "en", channels: "2", flushImmediate: true,
    assocLang: undefined, characteristics: undefined, audioCodec: undefined });
  media.close(); media.selectAudioTrack(0); expect(hls.destroy).toHaveBeenCalledOnce();
});

test("a DASH manifest's sound tracks are read and chosen through the same two calls", () => {
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, pause() {}, load() {}, removeAttribute() {}, remove() {} });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://fixture.test/video", "file");
  const dash = new WatchDashMedia(video as unknown as HTMLVideoElement, "https://fixture.test/video.mpd", new AbortController().signal, vi.fn());
  const tracks = [{ language: "en", label: null, roles: ["main"], codecs: "mp4a.40.2", channelsCount: 2, active: true },
    { language: "ja", label: "日本語", roles: [], codecs: "mp4a.40.2", channelsCount: null, active: false }];
  const player = { getAudioTracks: () => tracks, selectAudioTrack: vi.fn(), destroy: async () => {} };
  (dash as unknown as { player: typeof player }).player = player;
  (media as unknown as { dash: WatchDashMedia }).dash = dash;
  expect(media.audioTracks()).toEqual([{ id: 0, name: "main", language: "en", channels: "2", selected: true },
    { id: 1, name: "日本語", language: "ja", channels: undefined, selected: false }]);
  media.selectAudioTrack(2);
  expect(player.selectAudioTrack).not.toHaveBeenCalled();
  media.selectAudioTrack(1);
  expect(player.selectAudioTrack).toHaveBeenCalledExactlyOnceWith(tracks[1]);
  media.close();
});

test("subtitles of an HLS and a DASH video are chosen and turned off through the same two calls", () => {
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, pause() {}, load() {}, removeAttribute() {}, remove() {} });
  vi.stubGlobal("document", { createElement: () => video });
  const hlsMedia = new HTMLVideoMedia("https://fixture.test/video.m3u8", "hls"), dashMedia = new HTMLVideoMedia("https://fixture.test/video.mpd", "dash");
  const hls = { subtitleTracks: [{ name: "English", lang: "en" }, { name: "中文", lang: "zh" }], subtitleTrack: -1, destroy: vi.fn() };
  const tracks = [{ id: 7, language: "en", label: "English", roles: [], active: true }, { id: 9, language: "zh", label: null, roles: ["caption"], active: false }];
  const player = { getTextTracks: () => tracks, selectTextTrack: vi.fn(), destroy: async () => {} };
  const dash = new WatchDashMedia(video as unknown as HTMLVideoElement, "https://fixture.test/video.mpd", new AbortController().signal, vi.fn());
  Object.assign(dash, { player }); Object.assign(hlsMedia, { hls }); Object.assign(dashMedia, { dash });
  expect(hlsMedia.subtitleTracks()).toEqual([{ id: 0, name: "English", language: "en", selected: false }, { id: 1, name: "中文", language: "zh", selected: false }]);
  hlsMedia.selectSubtitleTrack(1);
  expect(hlsMedia.subtitleTracks()[1].selected).toBe(true);
  hlsMedia.selectSubtitleTrack(null);
  expect(hls.subtitleTrack).toBe(-1);
  expect(dashMedia.subtitleTracks()).toEqual([{ id: 7, name: "English", language: "en", selected: true }, { id: 9, name: "caption", language: "zh", selected: false }]);
  dashMedia.selectSubtitleTrack(9);
  dashMedia.selectSubtitleTrack(null);
  expect(player.selectTextTrack.mock.calls).toEqual([[tracks[1]], [undefined]]);
  hlsMedia.close(); dashMedia.close();
});

test("local audio changes refresh the owner UI without publishing shared playback or changing its page authority", async () => {
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, pause() {}, load() {}, removeAttribute() {}, remove() {} });
  vi.stubGlobal("document", { createElement: () => video });
  vi.spyOn(watchResource, "openWatchResource").mockResolvedValue({ url: "https://fixture.test/video", close: vi.fn() });
  const select = vi.fn(() => video.dispatchEvent(new Event("tracks")));
  const hls = { audioTracks: [{ name: "中文", lang: "zh" }], audioTrack: 0, setAudioOption: select, destroy: vi.fn() };
  const dispose = vi.fn(), page = new AppPage(crypto.randomUUID(), "https://fixture.test/page", vi.fn(), dispose, vi.fn());
  const provider = new PageSuppliedMedia(page, { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "file" });
  page.close();
  (provider as unknown as { hls: typeof hls }).hls = hls;
  const patch = vi.spyOn(provider, "patch");
  const changed = vi.fn(), publish = vi.fn(async () => {}), player = new WatchPlayer("room", true, provider, changed);
  player.activate(publish);
  try {
    expect(provider.audioTracks()).toEqual([{ id: 0, name: "中文", language: "zh", selected: true }]);
    provider.selectAudioTrack(0);
    await player.serialize(async () => {});
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ name: "中文", lang: "zh" }));
    expect(changed).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled(); expect(dispose).not.toHaveBeenCalled();
  } finally { player.close(); }
});

test("same-source retries restore only explicit and unique track choices, including subtitles off", () => {
  const en = { name: "Main", lang: "en", channels: "2" };
  const fr = { ...en, lang: "fr" };
  const open = (tracks = [en, fr]) => {
    const video = Object.assign(new EventTarget(), {
      requestVideoFrameCallback() {}, cancelVideoFrameCallback() {}, pause() {}, load() {}, removeAttribute() {}, remove() {},
    });
    vi.stubGlobal("document", { createElement: () => video });
    const media = new HTMLVideoMedia("https://fixture.test/video", "file");
    const hls = { audioTracks: tracks, subtitleTracks: tracks, audioTrack: 0, subtitleTrack: 0,
      setAudioOption: vi.fn(), destroy: vi.fn() };
    Object.assign(media, { hls });
    return { media, hls };
  };
  const original = open(), reordered = open([fr, en]), other = open([en, { ...en, lang: "ja" }]), ambiguous = open([en, fr, fr]);
  try {
    reordered.media.restoreTracks(original.media);
    expect(reordered.hls.setAudioOption).not.toHaveBeenCalled();
    expect(reordered.hls.subtitleTrack).toBe(0);
    original.media.selectAudioTrack(1);
    original.media.selectSubtitleTrack(0);
    reordered.media.restoreTracks(original.media);
    expect(reordered.hls.setAudioOption).toHaveBeenCalledWith(expect.objectContaining({ lang: "fr" }));
    expect(reordered.hls.subtitleTrack).toBe(1);
    original.media.selectSubtitleTrack(null);
    original.media.close();
    other.media.restoreTracks(original.media);
    expect(other.hls.setAudioOption).not.toHaveBeenCalled();
    expect(other.hls.subtitleTrack).toBe(-1);
    ambiguous.media.restoreTracks(original.media);
    expect(ambiguous.hls.setAudioOption).not.toHaveBeenCalled();
    ambiguous.media.selectAudioTrack(2);
    reordered.media.restoreTracks(ambiguous.media);
    expect(reordered.hls.setAudioOption).toHaveBeenCalledOnce();
  } finally {
    for (const { media } of [original, reordered, other, ambiguous]) media.close();
  }
});
