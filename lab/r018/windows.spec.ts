import { afterEach, expect, test, vi } from "vitest";
import { HTMLVideoMedia } from "../../src/client/channel/watch-media";
import { WatchPlayer } from "../../src/client/channel/watch-playback";
import { WatchHlsTimeline } from "../../src/client/channel/watch-hls-timeline";
import type Hls from "hls.js";

// The direct-element path does not read Native resources or use WASM byte budgets.
vi.mock("../../src/shared/media-resource", () => ({}));

class SyntheticVideo extends EventTarget {
  currentTime = 0;
  duration = Infinity;
  paused = true;
  ended = false;
  playbackRate = 1;
  readyState = 4;
  buffered = { length: 1, start: () => 0, end: () => 12 };
  pause() {}
  load() {}
  remove() {}
  removeAttribute() {}
}
afterEach(() => vi.unstubAllGlobals());

test("a failed format probe with two local windows for the same program", async () => {
  vi.stubGlobal("document", { createElement: () => new SyntheticVideo() });
  vi.stubGlobal("fetch", async () => { throw new TypeError("synthetic unreadable URL"); });
  const url = "https://media.invalid/opaque";
  const hostMedia = new HTMLVideoMedia(url);
  const viewerMedia = new HTMLVideoMedia(url, undefined, "media");
  const host = new WatchPlayer("room", true, hostMedia, () => {});
  const viewer = new WatchPlayer("room", false, viewerMedia, () => {});
  try {
    // Same initial windows as tests/watch-hls-timeline.test.ts. The viewer joined 6 s later.
    hostMedia.video.currentTime = 8;
    viewerMedia.video.currentTime = 2;
    if (import.meta.env.MODE !== "candidate") {
      await expect(host.ready()).rejects.toThrow("watch_source_inspection_unavailable");
      console.log("baseline: creator refused before publication");
      return;
    }
    await host.ready();
    await viewer.ready();
    host.calibrate(0, 0, 0);
    viewer.calibrate(0, 0, 0);
    const anchor = await host.sample();
    expect(anchor.timeline).toBe("media");
    expect(anchor.position).toBe(8);
    expect((await hostMedia.read()).duration).toBeNull();
    viewer.update(anchor);
    await viewer.serialize(async () => {});
    expect(viewer.error).toBeNull();

    const epoch = Date.parse("2026-11-15T00:00:00Z") / 1000;
    const viewerStart = epoch + 6;
    const fragment = { start: 0, end: 12, programDateTime: viewerStart * 1000,
      endProgramDateTime: (viewerStart + 12) * 1000, tagList: [], rawProgramDateTime: "2026-11-15T00:00:06Z" };
    const hls = { latestLevelDetails: { live: true, fragments: [fragment] } } as unknown as Hls;
    const expectedProgram = epoch + anchor.position;
    expect(new WatchHlsTimeline(hls, "program").localPosition(expectedProgram)).toBe(2);
    expect(() => new WatchHlsTimeline(hls, "media").read(viewerMedia.video)).toThrow("watch_live_timeline_unsupported");
    const actualProgram = viewerStart + viewerMedia.video.currentTime;
    expect(actualProgram - expectedProgram).toBe(6);
    console.log("candidate: viewer moved from local 2 to 8; 6 s ahead of host, no player error");
  } finally {
    host.close();
    viewer.close();
  }
});
