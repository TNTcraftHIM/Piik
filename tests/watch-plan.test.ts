import { expect, test } from "vitest";
import { defaultIndexedTracks, defaultMpdTracks, evidentlyAnotherVideo, watchOffers, watchRoutes } from "../src/client/channel/watch-plan";
import type { WatchIndexedChoice } from "../src/client/channel/watch-page-media";

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
function indexed(value: number, kind: "video" | "audio", size?: [number, number]): WatchIndexedChoice {
  const candidate = { id: id(value), order: value, name: kind, hostname: "media.test", mimeType: `${kind}/mp4`, totalSize: 100 };
  return { candidate, inspection: { candidate,
    metadata: { kind, codec: kind === "video" ? "avc1.640028" : "mp4a.40.2", duration: 60, firstPTS: 0, timescale: 1000, language: "und",
      ...(size ? { width: size[0], height: size[1] } : {}) },
    recipe: { choiceId: candidate.id, totalSize: 100, codec: "avc1.640028", timescale: 1000, mediaOffset: 40, initBase64: "aW5pdA==", segments: [[60, 1000]] } } };
}
function track(value: number, kind: "video" | "audio", extra: Partial<{ codec: string; height: number; bandwidth: number; role: string }> = {}) {
  const height = extra.height ?? null;
  return { id: id(value), kind, label: "", mimeType: `${kind}/mp4`, codec: extra.codec ?? (kind === "video" ? "avc1.640028" : "mp4a.40.2"),
    language: "und", role: extra.role ?? "", width: height && Math.round(height * 16 / 9), height, bandwidth: extra.bandwidth ?? null, frameRate: null };
}

test("a start tries the page's own source first, with the site's address behind the App's bytes, and the page last", () => {
  const choices = [{ id: id(1), order: 1, displayURL: "https://media.test/master.m3u8", name: "master.m3u8", format: "hls" as const },
    { id: id(2), order: 2, displayURL: "https://media.test/film.mp4", name: "film.mp4", format: "file" as const }];
  const mpd = [{ candidate: { id: id(3), order: 3, name: "manifest.mpd", hostname: "media.test" } }];
  expect(watchOffers({ choices, indexed: [indexed(4, "video", [1280, 720]), indexed(5, "audio")], mpd }, "https://site.test/watch")).toEqual([
    { kind: "forward", id: id(1) }, { kind: "direct", id: id(1) }, { kind: "forward", id: id(2) }, { kind: "direct", id: id(2) },
    { kind: "mpd", choiceId: id(3) }, { kind: "indexed", videoId: id(4), audioId: id(5) }, { kind: "website" }]);
  expect(watchOffers({ choices: [], indexed: [], mpd: [] }, null)).toEqual([]);
  expect(watchOffers({ choices: [], indexed: [], mpd: [] }, "https://site.test/watch")).toEqual([{ kind: "website" }]);
});

test("separately loaded tracks default to the largest picture and the sound beside it", () => {
  expect(defaultIndexedTracks([indexed(1, "video", [1280, 720]), indexed(2, "audio"), indexed(3, "video", [1920, 1080])]))
    .toEqual({ videoId: id(3), audioId: id(2) });
  expect(defaultIndexedTracks([indexed(1, "video", [1280, 720])])).toEqual({ videoId: id(1) });
  // Sound alone, or a track that could not be read, is not a video.
  expect(defaultIndexedTracks([indexed(2, "audio"), { candidate: indexed(1, "video").candidate, error: "watch_indexed_unsupported" }])).toBeUndefined();
});

test("a manifest defaults to the largest picture up to 1080 lines, the widest decoded codec among equals, and the main sound", () => {
  const catalog = { sourceId: id(9), tracks: [
    track(1, "video", { height: 2160, codec: "av01.0.12M.08" }), track(2, "video", { height: 1080, codec: "av01.0.08M.08" }),
    track(3, "video", { height: 1080, bandwidth: 4_000_000 }), track(4, "video", { height: 1080, bandwidth: 6_000_000 }), track(5, "video", { height: 720 }),
    track(6, "audio", { role: "dub" }), track(7, "audio", { role: "main" })] };
  expect(defaultMpdTracks(catalog)).toEqual({ sourceId: id(9), videoId: id(4), audioId: id(7) });
  // What this browser cannot play is never the default.
  expect(defaultMpdTracks(catalog, (_mime, codec) => !codec.startsWith("avc1"))).toEqual({ sourceId: id(9), videoId: id(2), audioId: id(7) });
  // With every picture above the limit the nearest one is taken; with no sound the picture goes alone.
  expect(defaultMpdTracks({ sourceId: id(9), tracks: [track(1, "video", { height: 2160 }), track(2, "video", { height: 1440 })] }))
    .toEqual({ sourceId: id(9), videoId: id(2) });
  expect(defaultMpdTracks({ sourceId: id(9), tracks: [track(6, "audio")] })).toBeUndefined();
});

test("a viewer's endpoint goes to the site first and to the sharer second, and only where it can", () => {
  const byteSource = { sessionId: id(1), resourceId: id(2), format: "hls" as const };
  const site = { kind: "website" as const, url: "https://site.test/watch", mediaUrl: "https://media.test/film.mp4" };
  expect(watchRoutes({ source: site, byteSource }, () => true)).toEqual(["direct", "peer"]);
  expect(watchRoutes({ source: site, byteSource }, () => false)).toEqual(["direct"]);
  expect(watchRoutes({ source: { kind: "website", url: "https://site.test/watch" }, byteSource }, () => true)).toEqual(["peer"]);
  // A page that only its own player can show asks its person: no route is taken alone.
  expect(watchRoutes({ source: { kind: "website", url: "https://site.test/watch" } }, () => true)).toEqual([]);
});

test.each([true, false])("the App's source order survives mixed DASH and HLS lists (DASH first: %s)", async dashFirst => {
  const { AppPage } = await import("../src/client/channel/app-link");
  const page = new AppPage(id(1), "https://page.test/watch", async () => ({
    choices: [{ id: id(2), order: dashFirst ? 1 : 0, name: "Playlist", displayURL: "https://media.test/master.m3u8", format: "hls" }],
    mpdCandidates: [{ id: id(3), order: dashFirst ? 0 : 1, name: "Manifest", hostname: "media.test" }],
    indexedCandidates: [], byteSource: null,
  }), () => {}, () => {});
  const { choices, mpdCandidates } = await page.mediaSources();
  const offers = watchOffers({ choices, mpd: mpdCandidates.map(candidate => ({ candidate })), indexed: [] }, page.url);
  const hls = [{ kind: "forward", id: id(2) }, { kind: "direct", id: id(2) }];
  const dash = { kind: "mpd", choiceId: id(3) };
  expect(offers).toEqual([...(dashFirst ? [dash, ...hls] : [...hls, dash]), { kind: "website" }]);
});

test("a resource of another length is refused; an equal or an unknown length proves nothing and passes", () => {
  // The advertisement the page loaded before the film.
  expect(evidentlyAnotherVideo(5400.04, 30)).toBe(true);
  // The film read by the site's player and by a playlist's sum, and any other resource as long as it.
  expect(evidentlyAnotherVideo(5400.04, 5400.5)).toBe(false);
  // A player whose length counts five minutes of stitched breaks: far inside the bound.
  expect(evidentlyAnotherVideo(5700, 5400)).toBe(false);
  // A short clip and the fifteen-second spot before it.
  expect(evidentlyAnotherVideo(40, 15)).toBe(true);
  expect(evidentlyAnotherVideo(null, 30)).toBe(false);
  expect(evidentlyAnotherVideo(5400.04, null)).toBe(false);
  expect(evidentlyAnotherVideo(undefined, undefined)).toBe(false);
});
