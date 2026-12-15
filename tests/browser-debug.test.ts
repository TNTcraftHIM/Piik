import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function browser(search = "?debug=1") {
  const page = Object.assign(new EventTarget(), {
    location: new URL(`https://private.example/r/1234${search}#v=private-grant`),
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  }) as unknown as Window;
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("navigator", { userAgent: "test-browser", language: "en", onLine: true });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  return page;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("Browser diagnostics", () => {
  it("records paired watch lengths with nothing switched on", async () => {
    browser("");
    const { exportBrowserDebug } = await import("../src/client/lib/debug");
    const { AppPage } = await import("../src/client/channel/app-link");
    const { preparePortableWatchMedia, preparePageSuppliedWatchMedia } = await import("../src/client/channel/watch-page-media");
    const resource = await import("../src/client/channel/watch-resource");
    class Video extends EventTarget {
      requestVideoFrameCallback() { return 1; }
      cancelVideoFrameCallback() {}
      currentTime = 0;
      duration: number;
      paused = true;
      playbackRate = 1;
      readyState = 4;
      ended = false;
      error = null;
      src = "";
      buffered = { length: 0 };
      removeAttribute() { this.src = ""; }
      pause() { this.paused = true; }
      load() {}
      remove = vi.fn();
      constructor(duration: number) { super(); this.duration = duration; }
    }
    const portableVideo = new Video(29), forwardedVideo = new Video(28);
    vi.stubGlobal("document", { visibilityState: "visible",
      createElement: vi.fn().mockReturnValueOnce(portableVideo).mockReturnValueOnce(forwardedVideo) });
    const releaseResource = vi.fn(), disposePage = vi.fn();
    const openResource = vi.spyOn(resource, "openWatchResource")
      .mockResolvedValue({ url: "https://private-reader.example/file.mp4", close: releaseResource });
    const page = new AppPage(crypto.randomUUID(), "https://private-player.example/", vi.fn(), disposePage, vi.fn());
    const read = vi.spyOn(page, "read")
      .mockResolvedValueOnce({ position: 1, paused: false, rate: 1, duration: 31, readyState: 4, ended: false, buffered: [] })
      .mockResolvedValueOnce({ position: 1, paused: false, rate: 1, duration: 32, readyState: 4, ended: false, buffered: [] });
    const signal = new AbortController().signal;
    const candidate = crypto.randomUUID();
    const source = { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "file" as const };
    const portable = await preparePortableWatchMedia(page, "https://private-portable.example/file.mp4", signal, "file", candidate);
    try {
      const forwarded = await preparePageSuppliedWatchMedia(page, source, signal, candidate);
      try {
        expect(read.mock.calls).toEqual([[candidate], [candidate]]);
        expect(openResource).toHaveBeenCalledExactlyOnceWith(source.resourceId, expect.any(Function), "player", expect.any(AbortSignal));
        page.close();
        expect(disposePage).not.toHaveBeenCalled();
        expect(releaseResource).not.toHaveBeenCalled();
        const report = JSON.parse(await exportBrowserDebug());
        const entries = report.events.filter((entry: { event: string }) => entry.event === "watch-offer-lengths");
        expect(entries.map((entry: { scope: string; details: object }) => [entry.scope, entry.details])).toEqual([
          ["channel", { player: 31, prepared: 29, format: null, forwarded: false }],
          ["channel", { player: 32, prepared: 28, format: "file", forwarded: true }],
        ]);
      } finally {
        forwarded.close();
      }
      expect(releaseResource).toHaveBeenCalledOnce();
      expect(disposePage).toHaveBeenCalledOnce();
      expect(forwardedVideo.remove).toHaveBeenCalledOnce();
    } finally {
      portable.close();
      page.close();
    }
    expect(portableVideo.remove).toHaveBeenCalledOnce();
  });

  it("exports numeric long-frame attribution and only measures callback gaps within one visible interval", async () => {
    const page = browser();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", doc);
    const request = vi.fn<(callback: FrameRequestCallback) => number>(() => 1);
    const cancel = vi.fn();
    Object.assign(page, { requestAnimationFrame: request, cancelAnimationFrame: cancel });
    const disconnect = vi.fn(), observe = vi.fn();
    vi.stubGlobal("PerformanceObserver", class {
      static supportedEntryTypes = ["long-animation-frame"];
      observe = observe;
      disconnect = disconnect;
      takeRecords = vi.fn().mockReturnValue([]).mockReturnValueOnce([
        { startTime: 25, duration: 85, styleAndLayoutStart: 99, layoutDuration: 0,
          scripts: [{ duration: 60, sourceURL: "synthetic-script-path" }] },
      ]);
    });
    const debug = await import("../src/client/lib/debug");
    const release = debug.installBrowserDebug();
    // The developer's flag adds the frame-gap loop and the console echo.
    expect(console.info).toHaveBeenCalled();
    const tick = (time: number) => request.mock.calls.at(-1)![0](time);
    tick(20);
    tick(90);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    tick(700);
    const report = JSON.parse(await debug.exportBrowserDebug());
    const samples = report.events.filter((entry: { scope: string }) => entry.scope === "performance");
    expect(samples.map((entry: { details: object }) => entry.details)).toEqual([
      { startElapsedMs: expect.any(Number), durationMs: 70 },
      { startElapsedMs: expect.any(Number), durationMs: 85, attributedScripts: 1, attributedScriptMs: 60,
        styleAndLayoutStartElapsedMs: expect.any(Number), styleDurationMs: null, layoutDurationMs: 0 },
    ]);
    expect(JSON.stringify(report)).not.toContain("synthetic-script-path");
    expect(JSON.parse(await debug.exportBrowserDebug()).events).toEqual(report.events);
    release?.();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith({ type: "long-animation-frame" });
    expect(JSON.parse(await debug.exportBrowserDebug()).events).toHaveLength(report.events.length);
  });

  it("keeps script coordinates for the entry and its JS chunks without saving media URLs or stack text", async () => {
    const page = browser("");
    const entry = new URL("/assets/index-sample.js", page.location.href).href;
    const chunk = new URL("/assets/ChannelPage-sample.js?token=private#private", page.location.href).href;
    const media = new URL("/media/private-file.mp4", page.location.href).href;
    vi.stubGlobal("document", { visibilityState: "visible", querySelector: () => ({ src: entry }) });
    const debug = await import("../src/client/lib/debug");
    const stop = debug.installBrowserDebug();
    try {
      const error = new TypeError(`failed to open ${media}:1:2`);
      error.stack = `${error}\n    at run (${entry}:3:4)`;
      for (const filename of [entry, chunk, media, new URL("/assets/private-file.mp4", entry).href])
        page.dispatchEvent(Object.assign(new Event("error"), { error, filename, lineno: 3, colno: 4 }));
      page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: error }));
      const records = page.__PIIK_DEBUG__!.events().filter(record => record.scope === "window");
      expect(records.map(record => record.details)).toEqual([
        { error: { name: "TypeError", stack: [{ asset: "index-sample.js", line: 3, column: 4 }] }, asset: "index-sample.js", line: 3, column: 4 },
        { error: { name: "TypeError", stack: [{ asset: "index-sample.js", line: 3, column: 4 }] }, asset: "ChannelPage-sample.js", line: 3, column: 4 },
        { error: { name: "TypeError", stack: [{ asset: "index-sample.js", line: 3, column: 4 }] } },
        { error: { name: "TypeError", stack: [{ asset: "index-sample.js", line: 3, column: 4 }] } }, { error: { name: "TypeError", stack: [{ asset: "index-sample.js", line: 3, column: 4 }] } },
      ]);
    } finally { stop(); }
  });

  it.each([false, true])("keeps safe window and ICE error facts in history (developer probes: %s)", async probes => {
    const page = browser(probes ? "?debug=1" : "");
    const debug = await import("../src/client/lib/debug");
    const rtc = await import("../src/client/lib/debug-webrtc");
    const stop = debug.installBrowserDebug();
    const connection = Object.assign(new EventTarget(), {
      connectionState: "connected", getSenders: () => [], getReceivers: () => [],
      getStats: async () => new Map(),
    });
    const release = rtc.observeDebugConnection(connection as unknown as RTCPeerConnection, { role: "receive" });
    try {
      const media = "https://fixture-media.invalid/SYNTH-MEDIA.mp4?token=SYNTH-TOKEN#SYNTH-FRAGMENT";
      const error = new Error(`loading ${media}`);
      error.name = "SYNTH-CUSTOM-NAME";
      error.stack = "Synthetic stack\nCookie: x=SYNTH-COOKIE";
      page.dispatchEvent(Object.assign(new Event("error"), { error }));
      page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: { media } }));
      page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new DOMException(media, "AbortError") }));
      page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new DOMException(media, "NotAllowedError") }));
      page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("watch_media_unsupported") }));
      page.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: { code: "file_storage_unavailable", detail: media } }));
      debug.debugError("playback", "failed", new Error("watch_media_unsupported"));
      debug.debugOperation("storage", "save")("failed", {}, new Error("file_storage_full"));
      connection.dispatchEvent(Object.assign(new Event("icecandidateerror"), {
        errorCode: 701, errorText: "STUN host lookup received error. errno=-2 c2.android.avc.encoder token=SYNTH-ICE-TOKEN",
        address: "192.0.2.45", port: 39451,
        url: "turn:private-user:private-pass@fixture-service.invalid:3478?token=private-turn-token&transport=tcp",
      }));
      connection.dispatchEvent(Object.assign(new Event("icecandidateerror"), {
        errorCode: 701, errorText: "", address: null, port: null, url: "stun:fixture-service.invalid:3478",
      }));
      const { addRemoteIceCandidate } = await import("../src/client/webrtc/remote-ice-candidate");
      const rejected = Object.assign(connection, {
        addIceCandidate: async () => { throw new DOMException("SYNTH-REJECTED-CANDIDATE", "OperationError"); },
      });
      await addRemoteIceCandidate(rejected as unknown as RTCPeerConnection, null);
      const ordinary = await debug.exportBrowserDebug();
      const detailed = await debug.exportBrowserDebug({ includeNetworkAddresses: true });
      const records: ReturnType<NonNullable<Window["__PIIK_DEBUG__"]>["events"]> = JSON.parse(ordinary).events;
      for (const marker of ["private-user", "private-pass", "private-turn-token", "SYNTH-MEDIA.mp4", "SYNTH-CUSTOM-NAME", "Synthetic stack", "SYNTH-TOKEN", "SYNTH-COOKIE", "SYNTH-FRAGMENT", "SYNTH-ICE-TOKEN"]) {
        expect(ordinary).not.toContain(marker);
        expect(detailed).not.toContain(marker);
      }
      for (const marker of ["fixture-service.invalid", "192.0.2.45", "39451"]) {
        expect(ordinary).not.toContain(marker);
        expect(detailed).toContain(marker);
      }
      expect(records.find(record => record.event === "ice-candidate-error")).toMatchObject({ details: { role: "receive", errorCode: 701, url: "turn:?transport=tcp" } });
      for (const report of [ordinary, detailed]) {
        const causes = JSON.parse(report).events.filter((record: { event: string }) => record.event === "ice-candidate-error");
        expect(causes.map((record: { details: object }) => record.details)).toEqual([
          expect.objectContaining({ errorCode: 701, errorText: "STUN host lookup received error. errno=-2 c2.android.avc.encoder [redacted credential]" }),
          expect.objectContaining({ errorCode: 701, errorText: "" }),
        ]);
      }
      expect(detailed).toContain("turn://fixture-service.invalid:3478?transport=tcp");
      if (!probes) expect(records.filter(record => record.scope === "window").map(({ details }) => details)).toEqual([
        { error: { name: "Error" } },
        { error: { name: "object" } },
        { error: { name: "AbortError", code: 20 } },
        { error: { name: "NotAllowedError", code: 0 } },
        { error: { name: "Error" } },
        { error: { name: "object", code: "file_storage_unavailable" } },
      ]);
      if (!probes) expect(records.find(record => record.scope === "storage" && record.event === "save-completed")?.details)
        .toMatchObject({ error: { name: "Error", code: "file_storage_full" } });
      if (!probes) expect(records.find(record => record.scope === "playback")?.details)
        .toEqual({ error: { name: "Error", code: "watch_media_unsupported" } });
      if (!probes) expect(records.find(record => record.event === "remote-candidate-rejected")?.details)
        .toMatchObject({ error: { name: "OperationError", code: 0 } });
    } finally {
      release();
      stop();
    }
  });

  it.each(["frame", "timeout", "close"])("exports a visible playback sample on %s", async outcome => {
    browser();
    vi.useFakeTimers();
    const { observeDebugPlayback } = await import("../src/client/lib/debug-webrtc");
    const { exportBrowserDebug } = await import("../src/client/lib/debug");
    const request = vi.fn<(cb: VideoFrameRequestCallback) => number>(() => 42);
    const cancel = vi.fn();
    const video = { requestVideoFrameCallback: request, cancelVideoFrameCallback: cancel,
      getBoundingClientRect: () => ({ width: 320, height: 180 }), ownerDocument: document,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 99 }) } as unknown as HTMLVideoElement;
    const release = observeDebugPlayback(video, () => ({ source: "screen", selected: true, presentedFrame: true }));
    expect(request).not.toHaveBeenCalled();
    const pending = exportBrowserDebug();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    if (outcome === "frame") request.mock.calls[0][0](0, { presentedFrames: 75 } as VideoFrameCallbackMetadata);
    if (outcome === "timeout") await vi.advanceTimersByTimeAsync(250);
    if (outcome === "close") release();
    const report = JSON.parse(await pending);
    expect(report.partial).toBe(false);
    const events = report.state.filter((event: { scope: string }) => event.scope === "playback");
    expect(report.events.filter((event: { scope: string }) => event.scope === "playback")).toEqual([]);
    if (outcome === "close") expect(events).toEqual([]);
    else expect(events[0].details).toMatchObject({ displayWidth: 320, displayHeight: 180,
      totalVideoFrames: 99, presentedFrames: outcome === "frame" ? 75 : null });
    if (outcome !== "frame") expect(cancel).toHaveBeenCalledWith(42);
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps simultaneous watch playback samples with their current activity", async () => {
    browser("");
    Object.assign(document, { visibilityState: "hidden" });
    const { observeDebugPlayback } = await import("../src/client/lib/debug-webrtc");
    const { exportBrowserDebug } = await import("../src/client/lib/debug");
    let currentActivity = "first-watch";
    const video = (frames: number) => ({ ownerDocument: document,
      getBoundingClientRect: () => ({ width: 320, height: 180 }),
      getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }),
    }) as unknown as HTMLVideoElement;
    const first = observeDebugPlayback(video(12), () => ({ source: "watch", activityId: currentActivity, selected: true, presentedFrame: true }));
    const second = observeDebugPlayback(video(3), () => ({ source: "watch", activityId: "second-watch", selected: false, presentedFrame: false }));
    const read = async () => JSON.parse(await exportBrowserDebug()).state
      .filter((event: { scope: string }) => event.scope === "playback")
      .map((event: { details: { activityId: string; totalVideoFrames: number } }) =>
        [event.details.activityId, event.details.totalVideoFrames]);
    try {
      expect(await read()).toEqual([["first-watch", 12], ["second-watch", 3]]);
      currentActivity = "readmitted-watch";
      expect(await read()).toEqual([["readmitted-watch", 12], ["second-watch", 3]]);
      first();
      expect(await read()).toEqual([["second-watch", 3]]);
    } finally { first(); second(); }
  });

  describe("composited frame diagnostics", () => {
    let media: typeof import("../src/client/channel/components/ChannelMedia");
    let debug: typeof import("../src/client/lib/debug");
    beforeEach(async () => {
      browser("");
      vi.stubGlobal("document", { documentElement: {}, visibilityState: "visible" });
      [media, debug] = await Promise.all([
        import("../src/client/channel/components/ChannelMedia"),
        import("../src/client/lib/debug"),
      ]);
    });

    it("exports the first composited frame only for negotiated flows", async () => {
      const stream = { id: "private-local-stream" } as MediaStream;
      const frame = vi.fn();
      for (const flow of [undefined, "flow-0"]) {
        let callback!: () => void;
        const video = Object.assign(new EventTarget(), { srcObject: stream, readyState: 4, currentTime: 0,
          requestVideoFrameCallback: (fn: () => void) => { callback = fn; return 1; }, cancelVideoFrameCallback: () => {} });
        const stop = media.observeChannelInputFrame(video as unknown as HTMLVideoElement, stream, flow, frame);
        callback();
        for (const event of ["resize", "enterpictureinpicture", "playing"]) video.dispatchEvent(new Event(event));
        callback(); stop();
      }
      expect(frame).toHaveBeenCalledTimes(2);
      const report = await debug.exportBrowserDebug();
      expect(report).not.toContain(stream.id);
      const events = JSON.parse(report).events.filter((event: { event: string }) => event.event === "first-composited-frame");
      expect(events.map((event: { details: unknown }) => event.details)).toEqual([{ flowId: "flow-0" }]);
    });
  });
  it("3.0 transport uses the shared collector and retires it with its peer", async () => {
    vi.useFakeTimers();
    const page = browser("");
    class Connection extends EventTarget {
      connectionState = "new";
      signalingState = "stable";
      getSenders = () => [];
      getReceivers = () => [];
      getStats = vi.fn(async () => new Map([["transport", { id: "transport", type: "transport", dtlsState: "new" }]]));
      close() { this.connectionState = "closed"; }
    }
    vi.stubGlobal("RTCPeerConnection", Connection);
    const debug = await import("../src/client/lib/debug");
    const { ChannelTransport } = await import("../src/client/channel/transport");
    const release = debug.installBrowserDebug();
    const transport = new ChannelTransport({ polite: true, iceServers: [], send: vi.fn(), receive: vi.fn(),
      connected: vi.fn(), roomData: vi.fn(), failed: vi.fn() });
    const error = new Event("error");
    Object.assign(error, { error: new Error("Synthetic browser diagnostic") });
    page.dispatchEvent(error);
    const report = JSON.parse(await debug.exportBrowserDebug());
    const peerStats = (record: { event: string; details: { role?: string } }) => record.event === "stats" && record.details.role === "channel-peer";
    expect(report.probes).toBe(false);
    expect(report.events.some((record: { scope: string }) => record.scope === "window")).toBe(true);
    // How the live connection stands is the report's state; a raw sample is not history.
    expect(report.events.some(peerStats)).toBe(false);
    expect(report.state.some(peerStats)).toBe(true);
    const connection = transport.pc as unknown as Connection;
    expect(connection.getStats).toHaveBeenCalledTimes(1);
    transport.close();
    const retired = JSON.parse(await debug.exportBrowserDebug());
    expect(retired.events).toContainEqual(expect.objectContaining({ event: "retired-stats", details: expect.objectContaining({ lifecycle: "retired" }) }));
    expect(connection.getStats).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    release?.();
  });

  it.each([false, true])("a failed transport retains its final statistics under its original identity (stats rejected: %s)", async rejected => {
    vi.useFakeTimers();
    browser("");
    let resolveStats!: (report: RTCStatsReport) => void;
    let rejectStats!: (error: unknown) => void;
    class Connection extends EventTarget {
      connectionState = "failed";
      iceConnectionState = "failed";
      iceGatheringState = "complete";
      signalingState = "stable";
      getSenders = () => [];
      getReceivers = () => [];
      getStats = vi.fn(() => {
        expect(this.connectionState).toBe("failed");
        return new Promise<RTCStatsReport>((resolve, reject) => { resolveStats = resolve; rejectStats = reject; });
      });
      close() { this.connectionState = "closed"; this.iceConnectionState = "closed"; }
    }
    vi.stubGlobal("RTCPeerConnection", Connection);
    const debug = await import("../src/client/lib/debug");
    const { ChannelTransport } = await import("../src/client/channel/transport");
    const transport = new ChannelTransport({ polite: true, iceServers: [],
      identity: { sessionId: "page", pairId: "failed-pair", peerId: "remote" },
      send: vi.fn(), receive: vi.fn(), connected: vi.fn(), roomData: vi.fn(), failed: vi.fn() });
    const connection = transport.pc as unknown as Connection;
    const outgoing = (transport as unknown as { sending: Map<string, { kind: string; senders: unknown[] }> }).sending;
    outgoing.set("failed-flow", { kind: "screen", senders: [] });
    expect(transport.close()).toBe(false);
    expect(connection.connectionState).toBe("closed");
    expect(outgoing.size).toBe(0);
    expect(connection.getStats).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    const exporting = debug.exportBrowserDebug();
    if (rejected) rejectStats(new DOMException("Final statistics unavailable", "InvalidStateError"));
    else resolveStats(new Map<string, object>([
      ["pair", { id: "pair", type: "candidate-pair", state: "failed", localCandidateId: "local", remoteCandidateId: "remote", requestsSent: 5, responsesReceived: 0 }],
      ["local", { id: "local", type: "local-candidate", candidateType: "host", protocol: "udp", address: "192.0.2.7", port: 50000 }],
      ["remote", { id: "remote", type: "remote-candidate", candidateType: "srflx", protocol: "udp", address: "203.0.113.7", port: 50001 }],
      ["transport", { id: "transport", type: "transport", dtlsState: "new", iceState: "failed", selectedCandidatePairId: null }],
    ]) as unknown as RTCStatsReport);
    const report = JSON.parse(await exporting);
    const event = report.events.find((event: { event: string }) => event.event === (rejected ? "collector-failed" : "retired-stats"));
    expect(event).toMatchObject({ scope: "webrtc", details: {
      pairId: "failed-pair", lifecycle: "retired", connectionState: "failed", iceConnectionState: "failed",
      outgoing: [{ flowId: "failed-flow", trackIds: [] }],
    } });
    if (rejected) {
      expect(event.details).toMatchObject({ collector: "getStats", statsState: "unavailable", error: { name: "InvalidStateError", message: "Final statistics unavailable" } });
      expect(report.partial).toBe(true);
      expect(report.collectorErrors).toContainEqual(expect.objectContaining({ collector: "getStats", pairId: "failed-pair", lifecycle: "retired" }));
    } else {
      expect(event.details.ice).toMatchObject({ pairs: { total: 1, failed: 1 }, selected: [] });
      expect(event.details.stats).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "candidate-pair", requestsSent: 5, responsesReceived: 0 }),
        expect.objectContaining({ type: "local-candidate", candidateType: "host", addressFamily: "IPv4" }),
        expect.objectContaining({ type: "remote-candidate", candidateType: "srflx", addressFamily: "IPv4" }),
        expect.objectContaining({ type: "transport", dtlsState: "new", iceState: "failed" }),
      ]));
      expect(JSON.stringify(event)).not.toContain("192.0.2.7");
      const detailed = JSON.parse(await debug.exportBrowserDebug({ includeNetworkAddresses: true }));
      expect(JSON.stringify(detailed.events)).toContain("192.0.2.7");
    }
    const again = JSON.parse(await debug.exportBrowserDebug());
    expect(again.state.filter((event: { event: string }) => event.event === "stats")).toEqual([]);
    expect(again.events).toEqual(report.events);
    expect(connection.getStats).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records native video frame counters while retaining track facts when statistics are unavailable", async () => {
    browser();
    const debug = await import("../src/client/lib/debug");
    const { debugTrack } = await import("../src/client/lib/debug-webrtc");
    const nativeStats = Object.create({
      get deliveredFrames() { return 40; },
      get discardedFrames() { return 2; },
      get totalFrames() { return 42; },
    });
    for (const [id, stats] of [["source", nativeStats], ["unsupported", undefined], ["unavailable", null]] as const) {
      const track = { id, kind: "video", readyState: "live", enabled: true, muted: false, contentHint: "motion",
        getSettings: () => ({ width: 1920, height: 1080, frameRate: 30, deviceId: "synthetic-device", imei: "synthetic-imei", serialNumber: "synthetic-serial" }),
        getConstraints: () => ({ groupId: { exact: "synthetic-group" } }) };
      if (stats !== undefined) Object.defineProperty(track, "stats", { get: () => stats });
      debugTrack(track as unknown as MediaStreamTrack, { senderTrackId: "generated-track" });
    }
    const exported = await debug.exportBrowserDebug();
    expect(exported).not.toMatch(/synthetic-(imei|serial)/);
    const tracks = JSON.parse(exported).events.map((event: { details: object }) => event.details);
    expect(tracks).toEqual([
      expect.objectContaining({ trackId: "source", senderTrackId: "generated-track",
        videoFrameStats: { deliveredFrames: 40, discardedFrames: 2, totalFrames: 42 } }),
      expect.objectContaining({ trackId: "unsupported", senderTrackId: "generated-track", enabled: true,
        settings: { width: 1920, height: 1080, frameRate: 30, deviceId: "synthetic-device" }, constraints: { groupId: { exact: "synthetic-group" } } }),
      expect.objectContaining({ trackId: "unavailable", senderTrackId: "generated-track", enabled: true,
        settings: { width: 1920, height: 1080, frameRate: 30, deviceId: "synthetic-device" }, constraints: { groupId: { exact: "synthetic-group" } } }),
    ]);
    expect(tracks[1]).not.toHaveProperty("videoFrameStats");
    expect(tracks[2]).not.toHaveProperty("videoFrameStats");
  });

  it("distinguishes Host input failure from a local stalled queue without exporting input authority or text", async () => {
    browser();
    const debug = await import("../src/client/lib/debug");
    const { RemoteInputSession } = await import("../src/client/remote-control/input-session");
    const scope = { pairId: "input-pair", publicationId: "screen", flowId: "screen-flow" };
    class Channel extends EventTarget {
      diagnosticScope = scope;
      readyState = "open";
      bufferedAmount = 0;
      sent: Record<string, unknown>[] = [];
      send(data: string) { this.sent.push(JSON.parse(data)); }
      close() { this.readyState = "closed"; }
      receive(data: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
    }
    const channel = new Channel();
    const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
    const grant = "b".repeat(64);
    const activate = () => {
      channel.receive({ platform: "windows", mode: "room", state: "ready" });
      session.request();
      const intent = channel.sent.at(-1)!.intent;
      channel.receive({ platform: "windows", mode: "room", state: "active", grant, intent, capabilities: ["text"] });
      return intent;
    };
    const first = activate();
    channel.receive({ platform: "windows", mode: "room", state: "failed", intent: first });
    expect(session.state?.state).toBe("failed");
    const second = activate();
    channel.bufferedAmount = 8193;
    session.input({ type: "text", text: "private input content" });
    expect(session.state?.state).toBe("failed");
    expect(channel.readyState).toBe("closed");
    const exported = await debug.exportBrowserDebug();
    const report = JSON.parse(exported);
    const remoteFailures = report.events.filter((row: { event: string; details: { control?: { state: string } } }) =>
      row.event === "send-failed" || row.event === "control-state" && row.details.control?.state === "failed");
    expect(remoteFailures).toMatchObject([
      { scope: "remote-input", event: "control-state", details: { ...scope, previous: { state: "active", mode: "room" },
        control: { state: "failed", requestId: first } } },
      { scope: "remote-input", event: "send-failed", details: { ...scope, state: "active", readyState: "open", bufferedAmount: 8193 } },
      { scope: "remote-input", event: "control-state", details: { ...scope, previous: { state: "active" }, control: { state: "failed", requestId: second } } },
    ]);
    expect(first).not.toBe(second);
    for (const value of [grant, "private input content"]) expect(exported).not.toContain(value);
    session.dispose();
  });

  it("collects current preview receive and playback evidence only at export, until owner retirement", async () => {
    browser();
    const debug = await import("../src/client/lib/debug");
    const rtc = await import("../src/client/lib/debug-webrtc");
    let decoded = 0;
    const connection = Object.assign(new EventTarget(), {
      connectionState: "connected", getSenders: () => [], getReceivers: () => [],
      getStats: vi.fn(async () => new Map([["video", {
        id: "video", type: "inbound-rtp", bytesReceived: 1234, framesDecoded: decoded,
      }]])),
    });
    const releaseConnection = rtc.observeDebugConnection(connection as unknown as RTCPeerConnection,
      { role: "native-preview", generation: 3 });
    let presentedFrame = false;
    const releasePlayback = rtc.observeDebugPlayback({
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      videoWidth: 854, videoHeight: 480, readyState: 4, paused: false, ended: false,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: 7, droppedVideoFrames: 1 }),
      ownerDocument: { visibilityState: "hidden" }, src: "private-video-url", title: "private-video-title",
    } as unknown as HTMLVideoElement, () => ({ source: "screen", flowId: "flow-0", selected: true, presentedFrame }));
    presentedFrame = true;
    expect(connection.getStats).not.toHaveBeenCalled();
    decoded = 8;
    const report = JSON.parse(await debug.exportBrowserDebug());
    expect(report.partial).toBe(false);
    expect(report.state).toContainEqual(expect.objectContaining({ event: "stats", details: expect.objectContaining({
      role: "native-preview", generation: 3,
      stats: [expect.objectContaining({ framesDecoded: 8, bytesReceived: 1234 })],
    }) }));
    expect(report.state).toContainEqual(expect.objectContaining({ event: "snapshot", details: expect.objectContaining({
      source: "screen", flowId: "flow-0", selected: true, presentedFrame: true, visibility: "hidden", displayWidth: 0, displayHeight: 0, presentedFrames: null, width: 854, height: 480, totalVideoFrames: 7, droppedVideoFrames: 1,
    }) }));
    expect(JSON.stringify(report)).not.toMatch(/private-video-(url|title)/);
    connection.connectionState = "closed";
    releaseConnection(); // Browser close() need not dispatch a state-change event.
    releasePlayback();
    const retired = JSON.parse(await debug.exportBrowserDebug());
    // Retirement keeps one final sample; it does not retain earlier live snapshots or keep polling.
    for (const said of [retired.state, retired.events]) {
      expect(said.filter((event: { event: string }) => event.event === "stats" || event.event === "snapshot")).toEqual([]);
    }
    expect(retired.events).toContainEqual(expect.objectContaining({ event: "retired-stats", details: expect.objectContaining({
      role: "native-preview", lifecycle: "retired", stats: [expect.objectContaining({ framesDecoded: 8 })],
    }) }));
    expect(connection.getStats).toHaveBeenCalledTimes(2);
  });

  it("bounds a stalled export snapshot without changing its media owner", async () => {
    browser();
    vi.useFakeTimers();
    const debug = await import("../src/client/lib/debug");
    const release = debug.registerDebugCollector("preview", () => new Promise(() => {}));
    const exporting = debug.exportBrowserDebug();
    await vi.advanceTimersByTimeAsync(1_000);
    const report = JSON.parse(await exporting);
    expect(report.partial).toBe(true);
    expect(report.collectorErrors).toContainEqual(expect.objectContaining({ collector: "preview" }));
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps explicit diagnostics through App entry without copying source credentials", async () => {
    browser("?debug=1&token=source-secret");
    const { withBrowserDebug } = await import("../src/client/lib/debug");
    const { clientLaunchURL } = await import("../src/client/lib/app-launch");
    const launched = new URL(clientLaunchURL(
      "https://site.example/?existing=1#owner=target-owner&piik-app=1",
      { lang: "en", theme: "light" },
    ));
    expect(launched.origin).toBe("https://site.example");
    expect(launched.search).toBe("?existing=1&debug=1");
    expect(new URLSearchParams(launched.hash.slice(1)).get("owner")).toBe("target-owner");
    expect(launched.href).not.toContain("source-secret");
    expect(withBrowserDebug("/join")).toBe("https://private.example/join?debug=1");
  });

  it("records with nothing switched on and starts no probe without the developer's flag", async () => {
    const page = browser("");
    const request = vi.fn(() => 1);
    Object.assign(page, { requestAnimationFrame: request, cancelAnimationFrame: vi.fn() });
    const observe = vi.fn();
    vi.stubGlobal("PerformanceObserver", class {
      static supportedEntryTypes = ["long-animation-frame"];
      observe = observe;
      disconnect = vi.fn();
      takeRecords = () => [];
    });
    const debug = await import("../src/client/lib/debug");
    expect(debug.withBrowserDebug("/join")).toBe("/join");
    const release = debug.installBrowserDebug();
    debug.debugEvent("capture", "requested", { resolution: "1080p" });
    debug.debugError("capture", "failed", new Error("private detail"));
    expect(console.info).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledWith({ type: "long-animation-frame" });
    const report = JSON.parse(await page.__PIIK_DEBUG__!.export());
    expect(report.probes).toBe(false);
    expect(report.events.map((record: { scope: string; event: string }) => [record.scope, record.event])).toEqual([
      ["app", "loaded"], ["capture", "requested"], ["capture", "failed"],
    ]);
    expect(report.events[0].details).toEqual({ longAnimationFrames: true, animationFrameGaps: false });
    release();
  });

  it("retains error causes, stacks and technical context while removing credentials and media", async () => {
    const page = browser("");
    const entry = new URL("/assets/index.js", page.location.href).href;
    vi.stubGlobal("document", { querySelector: () => ({ src: entry }) });
    const debug = await import("../src/client/lib/debug");
    const cleanup = debug.installBrowserDebug();
    let cause = Object.assign(new Error("driver stopped"), { errno: -9876 }) as Error;
    for (let i = 0; i < 6; i++) cause = new Error("SDK boundary", { cause });
    const error = new Error('Encoding failed: {"password":"secret-password"}', {
      cause: new Error("fetch https://user:secret-auth@example.test/api?token=secret-query#secret-fragment failed; Bearer secret-bearer", { cause }),
    });
    error.stack = `Error: failed\n    at open (${entry}?cap=secret-stack:42:7)\nother@https://remote.invalid/secret-path/file.js:1:2`;
    debug.debugError("capture", "failed", error, {
      connectionId: "connection-123", address: "192.0.2.1", requested: { width: 1920, fps: 60 },
      hostToken: "secret-host", nested: { icePwd: "secret-ice", cookie: "secret-cookie", sdp: "secret-sdp", remoteSdp: "secret-remote-sdp" },
      data: "secret-pixels", payload: "secret-audio",
      roomInteraction: { payload: { kind: "chat", text: "private-chat-contents" } },
      viewerGrant: "secret-grant", passwordHash: "secret-hash",
      transportError: "piik-client-v10.secret-capability Basic secret-basic\nCookie: session=secret-session; refresh=secret-refresh",
    });
    const report = await page.__PIIK_DEBUG__!.export();
    for (const secret of ["secret-stack", "secret-path", "secret-password", "secret-auth", "secret-query", "secret-fragment", "secret-bearer",
      "secret-host", "secret-ice", "secret-cookie", "secret-sdp", "secret-remote-sdp", "secret-pixels", "secret-audio", "private-grant",
      "secret-grant", "secret-hash", "secret-capability", "secret-basic", "secret-session", "secret-refresh", "private-chat-contents"])
      expect(report).not.toContain(secret);
    for (const useful of ["Encoding failed", "fetch", "index.js", "stack", "cause", "-9876", "connection-123", "1920"])
      expect(report).toContain(useful);
    expect(JSON.parse(report).events.at(-1).details.error.stack).toEqual([{ asset: "index.js", line: 42, column: 7 }]);
    cleanup?.();
  });

  it("shares one collection but projects network detail separately for each export", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    const cause = Object.assign(new Error("java.lang.IllegalStateException in MediaCodec.getOutputBuffer: c2.android.avc.encoder version 157.0.0.0"), { errno: -19 });
    debug.debugError("capture", "retired", new Error("open failed", { cause }), {
      roomId: "background-room", sdpType: "offer", sdpLineNumber: 2, grantCount: 1, accessToken: "seed-token",
      url: "turn:alice:seed-password@relay.example:3478?transport=udp", port: 3478,
    });
    const collect = vi.fn(() => debug.debugSample("transport", "snapshot", () => ({
      roomId: "background-room", address: "2001:db8::1", decoderImplementation: "hardware", codec: "AV1",
    })));
    const release = debug.registerDebugCollector("webrtc", collect);
    try {
      const [ordinary, detailed] = await Promise.all([debug.exportBrowserDebug(), debug.exportBrowserDebug({ includeNetworkAddresses: true })]);
      expect(collect).toHaveBeenCalledOnce();
      for (const result of [ordinary, detailed]) {
        for (const kept of ["offer", "sdpLineNumber", "grantCount", "-19", "java.lang.IllegalStateException", "MediaCodec.getOutputBuffer", "c2.android.avc.encoder", "157.0.0.0", "background-room", "hardware", "AV1"]) expect(result).toContain(kept);
        expect(result).not.toMatch(/alice|seed-password|seed-token/);
      }
      expect(ordinary).not.toMatch(/relay\.example|3478|2001:db8::1/);
      expect(detailed).toContain("relay.example:3478");
      expect(detailed).toContain("2001:db8::1");
      expect(JSON.parse(ordinary).collectors).toEqual({ registered: ["webrtc"], absent: [] });
    } finally { release(); }
  });

  it("keeps a twenty-participant multi-room snapshot and the cause of a retired operation", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    const sessions = Array.from({ length: 20 }, (_, id) => ({ id: crypto.randomUUID(), userId: String(id), online: true }));
    const rooms = Array.from({ length: 4 }, () => ({ roomId: crypto.randomUUID(), bindingId: crypto.randomUUID() }));
    const publications = rooms.flatMap(({ roomId }) => sessions.map(({ id }) => ({ roomId, sessionId: id, id: crypto.randomUUID(), kind: "screen" })));
    const pairs = sessions.slice(1).map(({ id }) => ({ pairId: crypto.randomUUID(), peerId: id, rooms: rooms.map(room => room.roomId),
      incoming: publications.filter(p => p.sessionId === id).map(p => ({ id: crypto.randomUUID(), publicationId: p.id, selected: true })),
      outgoing: publications.filter(p => p.sessionId === sessions[0].id).map(p => ({ id: crypto.randomUUID(), publicationId: p.id, selected: true })) }));
    const state = { sessions, rooms, publications, pairs, subscriptions: publications.map(p => p.id) };
    debug.registerDebugCollector("channel", () => debug.debugSample("channel", "media-snapshot", () => state));
    debug.debugError("storage", "restore-failed", "quota exhausted; token=SECRET", { hasPassword: true, hasOwnerKey: true, hasInviteKey: false, ownerKey: "SECRET-owner", inviteKey: "SECRET-invite", password: "SECRET" });
    const exported = await debug.exportBrowserDebug(), report = JSON.parse(exported);
    expect(report.state[0].details).toEqual(state);
    expect(report.partial).toBe(false);
    expect(report.events[0].details).toMatchObject({ hasPassword: true, hasOwnerKey: true, hasInviteKey: false, error: { name: "string", message: "quota exhausted; [redacted credential]" } });
    expect(exported).not.toContain("SECRET");
  });

  it("only marks the failed collection partial and preserves nested host state on recovery", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    let failed = true;
    debug.registerDebugCollector("room", () => {
      if (failed) debug.debugError("room", "collector-failed", new Error("host unavailable"), { collector: "room" });
      else debug.debugSample("room", "status", () => ({ host: { ready: true, count: 2, address: "192.0.2.1" }, rooms: [{ host: true }, { host: "native" }, { host: "relay.example", port: 3478 }],
        body: { status: "ready", ownerKey: "secret-owner" }, data: { bytes: 42 }, payload: [65, 66], text: "secret-chat" }));
    });
    const first = JSON.parse(await debug.exportBrowserDebug());
    expect(first.partial).toBe(true);
    expect(first.collectorErrors).toHaveLength(1);
    failed = false;
    const second = JSON.parse(await debug.exportBrowserDebug());
    expect(second).toMatchObject({ partial: false, collectorErrors: [], state: [{ details: { host: { ready: true, count: 2 }, rooms: [{ host: true }, { host: "native" }, {}],
      body: { status: "ready" }, data: { bytes: 42 } } }] });
    expect(JSON.stringify(second.state)).not.toMatch(/secret-owner|secret-chat|relay\.example|3478|"payload"/);
    expect(second.state[0].details.host).not.toHaveProperty("address");
    expect(second.events).toEqual(first.events);
  });

  it("bounds history by kind and by size, and reports eviction, truncation, retained range and collector failure", async () => {
    const page = browser();
    const debug = await import("../src/client/lib/debug");
    debug.installBrowserDebug();
    // A rare event, then one repeated far past its bound: the repeated kind gives up its own oldest.
    debug.debugEvent("webrtc", "path", { connectionId: "edge", route: "relay" });
    for (let revision = 0; revision < 8_300; revision++) debug.debugEvent("signal", "route", { revision });
    const routes = () => page.__PIIK_DEBUG__!.events().filter(event => event.event === "route");
    const saved = routes();
    expect(saved).toHaveLength(512);
    saved[0]!.details.revision = -1;
    expect(routes()[0]!.details.revision).toBe(8_300 - 512);
    // The size bound: the kind that holds the most gives way, and the others keep what they had.
    for (let index = 0; index < 1_100; index++) debug.debugEvent("capture", "state", { message: "界".repeat(9_000) });
    debug.debugError("webrtc", "collector-failed", new Error("stats unavailable"), { collector: "getStats", connectionId: "edge" });
    const report = JSON.parse(await debug.exportBrowserDebug());
    expect(report.events).toContainEqual(expect.objectContaining({ event: "path", details: { connectionId: "edge", route: "relay" } }));
    expect(report.history.maxEventsPerKind).toBe(512);
    expect(report.history.retainedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(report.events.filter((event: { event: string }) => event.event === "state").length).toBeLessThan(512);
    expect(report.events.filter((event: { event: string }) => event.event === "route")).toHaveLength(512);
    expect(report.history.retainedEvents).toBe(report.events.length);
    expect(report.history.evictedEvents).toBeGreaterThan(8_300 - 512);
    expect(report.history.truncatedEvents).toBe(0);
    expect(report.history.firstSequence).toBe(report.events[0].sequence);
    expect(report.history.lastAt).toBe(report.events.at(-1).at);
    expect(report.partial).toBe(true);
    expect(report.events).toContainEqual(expect.objectContaining({ event: "collector-failed", details: expect.objectContaining({ collector: "getStats", connectionId: "edge" }) }));
    expect(report.collectorErrors).toEqual([]);
  });

  it("returns retained evidence when optional Browser metadata never completes", async () => {
    browser();
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { userAgent: "known-browser", userAgentData: {
      getHighEntropyValues: () => new Promise(() => undefined),
    } });
    const debug = await import("../src/client/lib/debug");
    debug.debugEvent("capture", "active", { width: 1280 });
    const exporting = debug.exportBrowserDebug();
    await vi.advanceTimersByTimeAsync(1_000);
    const report = JSON.parse(await exporting);
    expect(report.environment.userAgent).toBe("known-browser");
    expect(report.events).toHaveLength(1);
    expect(report.partial).toBe(true);
    expect(report.collectorErrors[0].collector).toBe("environment");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("correlates existing RTC samples and DTLS events without adding statistics polls", async () => {
    const page = browser();
    vi.useFakeTimers();
    const debug = await import("../src/client/lib/debug");
    const rtc = await import("../src/client/lib/debug-webrtc");
    debug.installBrowserDebug();
    const transport = Object.assign(new EventTarget(), { state: "connecting" });
    const connection = Object.assign(new EventTarget(), {
      connectionState: "connecting", iceConnectionState: "checking", iceGatheringState: "complete", signalingState: "stable",
      getSenders: () => [{ transport }], getReceivers: () => [], getStats: vi.fn(),
    });
    const peer = connection as unknown as RTCPeerConnection;
    rtc.observeDebugConnection(peer, { connectionId: "local-edge", role: "send" });
    transport.state = "connected";
    transport.dispatchEvent(new Event("statechange"));
    rtc.debugRtcStats(peer, new Map([
      ["video", { id: "video", type: "outbound-rtp", framesEncoded: 60, totalEncodeTime: 0.3 }],
      ["codec", { id: "codec", type: "codec", mimeType: "video/H264", sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f" }],
      ["audio-codec", { id: "audio-codec", type: "codec", mimeType: "audio/opus", clockRate: 48000, channels: 2, sdpFmtpLine: "stereo=1;sprop-stereo=1" }],
      ["voice", { id: "voice", type: "inbound-rtp", kind: "audio", codecId: "audio-codec", trackIdentifier: "received-voice", packetsReceived: 20 }],
      ["private", { id: "private", type: "certificate", base64Certificate: "private-certificate" }],
    ]) as unknown as RTCStatsReport);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connection.getStats).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const history = page.__PIIK_DEBUG__!.events();
    expect(history.filter((event) => event.scope === "webrtc").every((event) => event.details.connectionId === "local-edge")).toBe(true);
    expect(history).toContainEqual(expect.objectContaining({ event: "dtls-state", details: expect.objectContaining({ state: "connected" }) }));
    const report = await debug.exportBrowserDebug();
    expect(report).toContain("framesEncoded");
    expect(report).toContain("stereo=1;sprop-stereo=1");
    expect(report).toContain("audio-codec");
    expect(report).toContain("received-voice");
    expect(report).toContain("packetization-mode=1;profile-level-id=42e01f");
    expect(report).not.toContain("private-certificate");
  });

  it("records a connection's path when it changes, and its raw samples only for a report or a developer", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    const rtc = await import("../src/client/lib/debug-webrtc");
    const sample = (state: string, requestsSent: number) => new Map<string, object>([
      ["chosen", { type: "candidate-pair", state, localCandidateId: "local", remoteCandidateId: "remote", requestsSent }],
      ["local", { type: "local-candidate", candidateType: "host", protocol: "udp" }],
      ["remote", { type: "remote-candidate", candidateType: "srflx" }],
      ["transport", { type: "transport", selectedCandidatePairId: "chosen" }],
      ["video", { id: "video", type: "inbound-rtp", framesDecoded: requestsSent }],
    ]) as unknown as RTCStatsReport;
    const connection = Object.assign(new EventTarget(), {
      connectionState: "connected", getSenders: () => [], getReceivers: () => [],
      getStats: vi.fn(async () => sample("succeeded", 9)),
    });
    const peer = connection as unknown as RTCPeerConnection;
    rtc.observeDebugConnection(peer, { connectionId: "edge", role: "receive" });
    // The owner's own samples: counters move on each, the path changes once.
    rtc.debugRtcStats(peer, sample("in-progress", 1));
    rtc.debugRtcStats(peer, sample("in-progress", 2));
    rtc.debugRtcStats(peer, sample("succeeded", 3));
    rtc.debugRtcStats(peer, sample("succeeded", 4));
    const history = (await import("../src/client/lib/debug")).exportBrowserDebug;
    const report = JSON.parse(await history());
    const paths = report.events.filter((event: { event: string }) => event.event === "path");
    expect(paths.map((event: { details: { ice: { selected: Array<{ state: string; requestsSent: number }> } } }) =>
      [event.details.ice.selected[0]!.state, event.details.ice.selected[0]!.requestsSent]))
      .toEqual([["in-progress", 1], ["succeeded", 3]]);
    // No raw sample enters the history, before a report or for one: the report's own is its state.
    expect(report.events.filter((event: { event: string }) => event.event === "stats")).toEqual([]);
    expect(report.state).toContainEqual(expect.objectContaining({ event: "stats",
      details: expect.objectContaining({ connectionId: "edge",
        stats: expect.arrayContaining([expect.objectContaining({ framesDecoded: 9 })]) }) }));
    // A second report has the same history: making the first one added nothing to it.
    const again = JSON.parse(await debug.exportBrowserDebug());
    expect(again.events).toEqual(report.events);
  });

  it("uses Firefox's selected ICE pair when no standard selection is available", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    const rtc = await import("../src/client/lib/debug-webrtc");
    const records = new Map<string, object>([
      ["firefox", { type: "candidate-pair", state: "succeeded", selected: true, nominated: true,
        localCandidateId: "local", remoteCandidateId: "remote" }],
      ["standard", { type: "candidate-pair", state: "succeeded", nominated: true }],
      ["local", { type: "local-candidate", candidateType: "host", protocol: "udp", address: "2001:db8::1" }],
      ["remote", { type: "remote-candidate", candidateType: "host", address: "2001:db8::2" }],
    ]);
    const connection = Object.assign(new EventTarget(), {
      connectionState: "connected", getSenders: () => [], getReceivers: () => [],
      getStats: async () => records,
    }) as unknown as RTCPeerConnection;
    rtc.observeDebugConnection(connection, { connectionId: "viewer" });
    const selected = async () => {
      const report = JSON.parse(await debug.exportBrowserDebug());
      return report.state.find((entry: { event: string }) => entry.event === "stats").details.ice.selected;
    };

    expect(await selected()).toEqual([expect.objectContaining({
      state: "succeeded", dtlsState: null, protocol: "udp", localFamily: "IPv6", remoteFamily: "IPv6",
    })]);
    records.set("transport", { type: "transport", selectedCandidatePairId: "standard", dtlsState: "connected" });
    expect(await selected()).toEqual([expect.objectContaining({
      state: "succeeded", dtlsState: "connected", protocol: null,
    })]);
  });

  it.each(["", "?debug=1"])("keeps all ICE samples and their selected evidence (%s)", async search => {
    browser(search);
    const debug = await import("../src/client/lib/debug");
    const rtc = await import("../src/client/lib/debug-webrtc");
    const connection = Object.assign(new EventTarget(), { getSenders: () => [], getReceivers: () => [],
      getStats: async () => records });
    const peer = connection as unknown as RTCPeerConnection;
    rtc.observeDebugConnection(peer, { connectionId: "many-interfaces", role: "receive" });
    const records = new Map<string, object>();
    for (let index = 0; index < 70; index++) {
      records.set(`pair-${index}`, { type: "candidate-pair", state: "failed" });
    }
    records.set("chosen", { type: "candidate-pair", state: "succeeded",
      localCandidateId: "local", remoteCandidateId: "remote", requestsSent: 4, responsesReceived: 3 });
    records.set("local", { type: "local-candidate", candidateType: "host", protocol: "udp", address: "192.0.2.1" });
    records.set("remote", { type: "remote-candidate", candidateType: "srflx", foundation: "1", address: "192.0.2.2" });
    records.set("transport", { type: "transport", selectedCandidatePairId: "chosen" });
    rtc.debugRtcStats(peer, records as unknown as RTCStatsReport);
    const report = JSON.parse(await debug.exportBrowserDebug());
    const sample = (search ? report.events : report.state).find((entry: { event: string }) => entry.event === "stats");
    expect(report.partial).toBe(false);
    expect(sample.truncated).toBeUndefined();
    if (!search) expect(report.history.truncatedEvents).toBe(0);
    expect(sample.details.stats).toHaveLength(records.size);
    expect(sample.details.ice.pairs).toMatchObject({ total: 71, failed: 70, succeeded: 1 });
    expect(sample.details.ice.selected).toEqual([{
      state: "succeeded", dtlsState: null,
      localType: "host", remoteType: "srflx", protocol: "udp", localFamily: "IPv4", remoteFamily: "IPv4", natTraversalPath: "ordinary",
      requestsSent: 4, responsesReceived: 3, currentRoundTripTime: null,
    }]);
    expect(JSON.stringify(sample.details.ice)).not.toContain("192.0.2.");
  });

  it("redacts underscore credentials, truncated quoted secrets, content URIs, proxy auth and inline endpoints without corrupting versions", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    debug.debugEvent("auth", "failed", {
      sourceAddress: "198.51.100.1",
      destinationHost: "dest.example",
      bindPort: 4444,
      invitationURL: "https://temporary-example.app.lhr.life/hidden-room#hidden-invitation",
      message: [
        "access_token=secret-access-val refresh_token=secret-refresh-val room_grant=secret-grant-val",
        "Proxy-Authorization: Basic secret-proxy-creds",
        "open content://media/external_private/downloads/314159",
        "inline turn:relay.example:3478?transport=tcp and 192.0.2.8:4567: refused [2001:db8::1]:443 [fe80::2%eth0]:5353 fe80::1",
        "keep version 157.0.0.0 and 3.0.0.1 at NativeRuntime.java:60 std::io dead::beef time 12:34:56 errno=-19",
      ].join("\n"),
      truncatedQuote: 'token="my secret truncated value',
    });
    const ordinary = await debug.exportBrowserDebug();
    const detailed = await debug.exportBrowserDebug({ includeNetworkAddresses: true });
    for (const report of [ordinary, detailed]) {
      for (const secret of [
        "secret-access-val",
        "secret-refresh-val",
        "secret-grant-val",
        "secret-proxy-creds",
        "hidden-room",
        "hidden-invitation",
        "external_private",
        "my secret truncated value",
      ]) {
        expect(report).not.toContain(secret);
      }
      for (const kept of [
        "157.0.0.0",
        "3.0.0.1",
        "NativeRuntime.java:60",
        "std::io",
        "dead::beef",
        "12:34:56",
        "errno=-19",
      ]) {
        expect(report).toContain(kept);
      }
    }
    for (const network of ["198.51.100.1", "dest.example", "4444", "relay.example", "3478", "192.0.2.8", "4567", "2001:db8::1", "fe80::2", "eth0", "fe80::1"]) {
      expect(ordinary).not.toContain(network);
    }
    expect(ordinary).not.toContain("temporary-example.app.lhr.life");
    const parsedOrdinary = JSON.parse(ordinary);
    expect(parsedOrdinary.events[0].details.message).toContain("inline turn:?transport=tcp and [endpoint]: refused [endpoint] [endpoint] [endpoint]");
    expect(parsedOrdinary.events[0].details.truncatedQuote).toBe("[redacted credential]");
    for (const network of ["198.51.100.1", "dest.example", "4444", "turn://relay.example:3478?transport=tcp", "192.0.2.8:4567", "[2001:db8::1]:443", "fe80::1"]) {
      expect(detailed).toContain(network);
    }
  });

  it("records ordinary events and 1 Hz RTC stats ticks without hot-path JSON.stringify or TextEncoder work", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    const rtc = await import("../src/client/lib/debug-webrtc");
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const encoderSpy = vi.spyOn(globalThis, "TextEncoder");
    const connection = Object.assign(new EventTarget(), {
      connectionState: "connected", getSenders: () => [], getReceivers: () => [],
      getStats: async () => new Map(),
    }) as unknown as RTCPeerConnection;
    const release = rtc.observeDebugConnection(connection, { connectionId: "hot-path", role: "receive" });
    try {
      for (let i = 0; i < 600; i++) {
        debug.debugEvent("signal", "tick", { i, state: "connected", url: "https://user:secret@example.test/p?token=secret-hot" });
      }
      const stats = (requestsSent: number) => new Map<string, object>([
        ["chosen", { type: "candidate-pair", state: "succeeded", localCandidateId: "l", remoteCandidateId: "r", requestsSent, currentRoundTripTime: 0.02 }],
        ["l", { type: "local-candidate", candidateType: "host", protocol: "udp", address: "192.0.2.1" }],
        ["r", { type: "remote-candidate", candidateType: "srflx", foundation: "1", address: "192.0.2.2" }],
        ["t", { type: "transport", selectedCandidatePairId: "chosen", dtlsState: "connected" }],
      ]) as unknown as RTCStatsReport;
      rtc.debugRtcStats(connection, stats(1));
      rtc.debugRtcStats(connection, stats(2));
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(encoderSpy).not.toHaveBeenCalled();
      stringifySpy.mockRestore();
      encoderSpy.mockRestore();
      const report = await debug.exportBrowserDebug();
      expect(report).not.toContain("secret-hot");
      expect(report).not.toContain("user:secret");
      const ticks = JSON.parse(report).events.filter((e: { event: string }) => e.event === "tick");
      expect(ticks).toHaveLength(512);
      expect(ticks[0].details.i).toBe(88);
      expect(ticks.at(-1).details.i).toBe(599);
    } finally {
      release();
    }
  });

  it("scrubs inline data URLs at capture time so an 8 MiB resource in an error does not evict the failure", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    const uninstall = debug.installBrowserDebug();
    try {
      window.__PIIK_DEBUG__!.clear();
      const hugeDataUrl = `data:video/mp4;base64,${"A".repeat(8 * 1024 * 1024)}`;
      const returned = debug.debugError("playback", "play-failed", new Error(`failed to load ${hugeDataUrl}`), { operationId: 42 });
      expect((returned as { message?: string })?.message).toBe("failed to load [redacted resource]");
      const liveEvents = window.__PIIK_DEBUG__!.events();
      expect(liveEvents).toHaveLength(1);
      expect(JSON.stringify(liveEvents[0])).not.toContain("AAAA");

      const report = JSON.parse(await debug.exportBrowserDebug());
      expect(report.events).toHaveLength(1);
      expect(report.events[0].details.operationId).toBe(42);
      expect(report.events[0].details.error.message).toBe("failed to load [redacted resource]");
      expect(report.history.evictedEvents).toBe(1); // only the pre-clear app/loaded event
      expect(report.history.truncatedEvents).toBe(0);
      expect(report.history.retainedBytes).toBe(new TextEncoder().encode(JSON.stringify(report.events[0])).byteLength);
    } finally {
      uninstall();
    }
  });

  it("accounts exact compact JSON UTF-8 bytes including escapes, Unicode, lone surrogates and truncated multiline payloads", async () => {
    browser("");
    const debug = await import("../src/client/lib/debug");
    const uninstall = debug.installBrowserDebug();
    try {
      window.__PIIK_DEBUG__!.clear();
      const encoder = new TextEncoder();

      // Benign 1.5M-line payload expands from 7.5M chars to >9M compact JSON bytes because of \n escaping.
      debug.debugEvent("diag", "multiline", { textNote: "word\n".repeat(1_500_000) });

      // Tricky JSON escaping, multibyte UTF-8, lone surrogates, key collision after redaction, circular & throwing getter.
      const circular: Record<string, unknown> = { ok: true };
      circular.self = circular;
      const tricky: Record<string, unknown> = {
        escapes: 'quote"slash\\bs\bff\fnl\ncr\rtab\tctrl\x00\x07\x1f',
        unicode: "café 中文 🚀",
        surrogates: "hi\ud800mid\udfffend",
        numbers: [0, -0, 123.45, Number.NaN, Number.POSITIVE_INFINITY, true, false, null, undefined],
        circular,
        "token=first": "alpha",
        "token=second": "beta",
      };
      Object.defineProperty(tricky, "broken", { enumerable: true, get() { throw new Error("boom"); } });
      debug.debugEvent("diag", "tricky", tricky);

      const report = JSON.parse(await debug.exportBrowserDebug());
      expect(report.events).toHaveLength(2);
      expect(report.events[0].truncated).toBe(true);
      expect(report.events[0].details.textNote).toBe("[truncated]");
      expect(report.history.retainedBytes).toBeLessThanOrEqual(report.history.maxBytes);

      const exactCompactBytes = report.events.reduce(
        (sum: number, event: unknown) => sum + encoder.encode(JSON.stringify(event)).byteLength,
        0,
      );
      expect(report.history.retainedBytes).toBe(exactCompactBytes);
      expect(exactCompactBytes).toBeLessThanOrEqual(report.history.maxBytes);
    } finally {
      uninstall();
    }
  });
});


type AudioDiagnosticEvent = { event: string; details: {
  role?: string; trackId?: string; outputTrackId?: string; gain?: number;
  settings?: { channelCount?: number }; route?: string;
} };

it("microphone diagnostics distinguish raw input from the output graph and follow replacement", async () => {
  browser("");
  const debug = await import("../src/client/lib/debug");
  const { MicrophoneInput } = await import("../src/client/media/microphone-input");
  const track = (id: string, channelCount: number) => ({ id, kind: "audio", readyState: "live", enabled: true,
    muted: false, contentHint: "", onended: null, stop: vi.fn(),
    getSettings: vi.fn(() => ({ channelCount, sampleRate: 48000 })),
    getConstraints: () => ({ channelCount: { ideal: 2 }, echoCancellation: false }) });
  const input = track("raw-mono", 1), next = track("raw-stereo", 2), output = track("graph-output", 2);
  const stream = (current: ReturnType<typeof track>) => ({ getAudioTracks: () => [current], getTracks: () => [current] });
  const node = () => ({ channelCount: 2, channelCountMode: "max", connect: vi.fn(), disconnect: vi.fn() });
  const gain = { ...node(), gain: { value: .5, setTargetAtTime: vi.fn() } };
  const destination = { ...node(), stream: stream(output) };
  const context = { state: "running", sampleRate: 48000, createGain: () => gain,
    createAnalyser: () => ({ ...node(), fftSize: 256 }), createMediaStreamSource: vi.fn(node),
    createMediaStreamDestination: () => destination, close: vi.fn(async () => {}) };
  const microphone = new MicrophoneInput(stream(input) as unknown as MediaStream, context as unknown as AudioContext, .5, vi.fn());
  const first = JSON.parse(await debug.exportBrowserDebug()) as { events: AudioDiagnosticEvent[]; state: AudioDiagnosticEvent[] };
  // The live input is the report's state, and is not history.
  const raw = first.state.find(event => event.details.role === "microphone-input");
  expect(raw?.details.settings?.channelCount).toBe(1);
  expect(first.events.find(event => event.details.role === "microphone-input")).toBeUndefined();
  expect(raw?.details.outputTrackId).toBe("graph-output");
  expect(first.state.find(event => event.event === "microphone-graph")?.details.gain).toBe(.5);
  await microphone.configure(stream(next) as unknown as MediaStream, false);
  const second = JSON.parse(await debug.exportBrowserDebug()) as { events: AudioDiagnosticEvent[]; state: AudioDiagnosticEvent[] };
  const latest = second.state.filter(event => event.details.role === "microphone-input").at(-1);
  expect(latest?.details.trackId).toBe("raw-stereo");
  expect(latest?.details.settings?.channelCount).toBe(2);
  microphone.close();
  const closed = JSON.parse(await debug.exportBrowserDebug()) as { events: AudioDiagnosticEvent[]; state: AudioDiagnosticEvent[] };
  expect(closed.state).toEqual([]);
  expect(closed.events).toHaveLength(second.events.length);
  expect(input.getSettings).toHaveBeenCalledTimes(1);
  expect(next.getSettings).toHaveBeenCalledTimes(1);
  expect(input.stop).toHaveBeenCalledOnce();
  expect(next.stop).toHaveBeenCalledOnce();
});

it("playback diagnostics distinguish native-element and gain-graph playback without changing channel policy", async () => {
  browser();
  const debug = await import("../src/client/lib/debug");
  const { ViewerAudio } = await import("../src/client/media/viewer-audio");
  class Stream {
    constructor(public tracks: unknown[]) {}
    getAudioTracks() { return this.tracks; }
  }
  vi.stubGlobal("MediaStream", Stream);
  const track = { id: "received-stereo", kind: "audio", readyState: "live", enabled: true, muted: false,
    contentHint: "", getSettings: () => ({ channelCount: 2 }), getConstraints: () => ({}) };
  const video = Object.assign(new EventTarget(), { volume: 1, muted: false, paused: false, ended: false });
  const node = { channelCount: 2, channelCountMode: "max", connect: vi.fn(), disconnect: vi.fn() };
  const context = Object.assign(new EventTarget(), { state: "running", sampleRate: 48000, destination: { channelCount: 2 },
    createGain: () => ({ ...node, gain: { value: 1 } }), createMediaStreamSource: () => ({ ...node }), close: vi.fn(async () => {}) });
  vi.stubGlobal("AudioContext", function () { return context; });
  const audio = new ViewerAudio(video as unknown as HTMLMediaElement, vi.fn());
  audio.bind(new Stream([track]) as unknown as MediaStream);
  let events = JSON.parse(await debug.exportBrowserDebug()).state as AudioDiagnosticEvent[];
  expect(events.find(event => event.event === "playback-graph")?.details.route).toBe("native-element");
  audio.setLevel(.5);
  events = JSON.parse(await debug.exportBrowserDebug()).state as AudioDiagnosticEvent[];
  const graph = events.filter(event => event.event === "playback-graph").at(-1);
  expect(graph?.details).toMatchObject({ trackId: "received-stereo", route: "web-audio", gain: .5,
    requestedLevel: .5, sourceNodeChannels: 2, destinationNodeChannels: 2 });
  audio.dispose();
  expect(JSON.parse(await debug.exportBrowserDebug()).state).toEqual([]);
});

it("exports current Core pair, flow and helper facts without borrowing a sibling's connection or frames", async () => {
  vi.useFakeTimers();
  const page = browser();
  vi.stubGlobal("location", page.location);
  vi.stubGlobal("history", { state: null });
  Object.assign(document, { documentElement: { lang: "en" } });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  class Socket { static OPEN = 1; readyState = 1; send() {} close() { this.readyState = 3; } }
  vi.stubGlobal("WebSocket", Socket);
  class Connection extends EventTarget {
    static all: Connection[] = [];
    readonly index = Connection.all.push(this) - 1;
    connectionState = this.index ? "connected" : "connecting";
    iceConnectionState = this.index ? "connected" : "checking";
    signalingState = "stable";
    decoded = 0;
    getSenders = () => [];
    getReceivers = () => [];
    getStats = vi.fn(async () => new Map([
      ["same-transport-id", { id: "same-transport-id", type: "transport", dtlsState: this.index ? "connected" : "new" }],
      ["same-rtp-id", { id: "same-rtp-id", type: "inbound-rtp", kind: "video", trackIdentifier: `track-${this.index}`,
        transportId: "same-transport-id", framesDecoded: this.decoded }],
    ]));
    close() { this.connectionState = "closed"; }
  }
  vi.stubGlobal("RTCPeerConnection", Connection);
  const debug = await import("../src/client/lib/debug");
  const { ChannelSession } = await import("../src/client/channel/session");
  const { channelConnectionPreview } = await import("../src/client/pages/ChannelConnectionsPreview");
  const state = channelConnectionPreview("both").state;
  state.publications = state.publications.filter(p => p.kind === "screen");
  state.publications[1].sessionId = "friend"; state.publications[1].userId = "friend-user";
  state.subscriptions = state.publications.map(p => p.id);
  state.publications[0].source!.name = "private window title";
  state.users[0].name = "private participant name";
  state.sessions = [{ ...state.sessions[0], id: "self", helperSessionId: "local-app" },
    { ...state.sessions[0], id: "local-app" }, ...state.sessions.filter(endpoint => endpoint.id !== "self")];
  state.voice = [{ sessionId: "self", roomId: "room", muted: false, deafened: true },
    { sessionId: "friend", roomId: "room", muted: true, deafened: false }];
  Object.assign(state.sessions[0], { name: "private endpoint name", extra: "private endpoint extra" });
  Object.assign(state.voice[0], { extra: "private voice extra" });
  state.pairs = ["host", "friend"].map((peerId, i) => ({ id: `pair-${i}`, peerId, rooms: [], canReceiveVideoLayers: false,
    outgoing: [], incoming: [{ id: `flow-${i}`, publicationId: state.publications[i].id, selected: true, inputFlowId: null }] }));
  const session = new ChannelSession();
  session.start();
  // Feed the existing owners controlled authority/RTC boundary values; no media or network is started.
  const owner = session as unknown as { view: object; media: { update(id: string, state: unknown): void; peers: Map<string, any> } };
  Object.assign(session, { view: { ...session.getSnapshot(), state, sessionId: "self", connection: "connected" },
    app: { connected: true, screens: new Set(), close() {}, stopCaptures() {}, recordReceiver() {}, retainReceiverStats(reading: Promise<void>) { void reading.catch(() => {}); } } });
  owner.media.update("self", state);
  for (const [i, plan] of state.pairs.entries()) {
    const transport = owner.media.peers.get(plan.id).transport;
    transport.remoteIds.set(`stream-${i}`, `flow-${i}`);
    transport.receiving.set(`stream-${i}`, { getTracks: () => [{ id: `track-${i}` }], removeTrack() {} });
  }
  try {
    const read = async () => JSON.parse(await debug.exportBrowserDebug());
    const first = await read(), stats = first.state.filter((e: any) => e.event === "stats");
    expect(stats.map((e: any) => [e.details.sessionId, e.details.pairId, e.details.peerId]))
      .toEqual([["self", "pair-0", "host"], ["self", "pair-1", "friend"]]);
    expect(stats.map((e: any) => e.details.incoming)).toEqual([
      [{ flowId: "flow-0", trackIds: ["track-0"] }], [{ flowId: "flow-1", trackIds: ["track-1"] }],
    ]);
    const context = first.state.find((e: any) => e.event === "media-snapshot").details;
    expect(context).toMatchObject({ appControlReady: true, nativeSessionIds: [],
      helperSessionId: "local-app", subscriptions: state.publications.map(publication => publication.id) });
    expect(context.sessions).toEqual(state.sessions.map(({ id, userId, online, helperSessionId }) => ({
      id, userId, online, helperSessionId: helperSessionId ?? null,
    })));
    expect(context.voice).toEqual(state.voice.map(({ sessionId, roomId, muted, deafened }) => ({ sessionId, roomId, muted, deafened })));
    expect(context.pairs[0].incoming[0]).toMatchObject({ id: "flow-0", publicationId: state.publications[0].id, selected: true });
    expect(first.events.filter((e: any) => e.event === "created").map((e: any) =>
      [e.details.pairId, e.details.connectionState])).toEqual([["pair-0", "connecting"], ["pair-1", "connected"]]);
    expect(stats.every((e: any) => e.details.stats.find((r: any) => r.type === "inbound-rtp").framesDecoded === 0)).toBe(true);
    Connection.all[1].decoded = 12;
    const second = await read();
    const latest = second.state.filter((e: any) => e.event === "stats").slice(-2);
    expect(latest.map((e: any) => [e.details.pairId, e.details.stats.find((r: any) => r.type === "inbound-rtp").framesDecoded]))
      .toEqual([["pair-0", 0], ["pair-1", 12]]);
    for (const secret of ["private window title", "private participant name", "private endpoint name", "private endpoint extra", "private voice extra", "private-grant"])
      expect(JSON.stringify(second)).not.toContain(secret);
    const next = { ...state, pairs: state.pairs.slice(0, 1), voice: [],
      sessions: state.sessions.map(endpoint => ({ ...endpoint, helperSessionId: undefined })) };
    Object.assign(owner.view, { state: next }); owner.media.update("self", next);
    const updated = (await read()).state.find((e: any) => e.event === "media-snapshot").details;
    expect(updated.helperSessionId).toBeNull();
    expect(updated.sessions.every((endpoint: { helperSessionId: string | null }) => endpoint.helperSessionId === null)).toBe(true);
    expect(updated.voice).toEqual([]);
    expect(Connection.all[1].getStats).toHaveBeenCalledTimes(3);
    session.close();
    const retired = await read();
    // A closed session says nothing, and none of the three earlier answers entered the history.
    for (const said of [retired.state, retired.events]) {
      expect(said.filter((e: any) => e.event === "media-snapshot")).toEqual([]);
    }
    expect(retired.events.filter((e: any) => e.event === "retired-stats").map((e: any) => e.details.pairId))
      .toEqual(["pair-1", "pair-0"]);
    expect(Connection.all[0].getStats).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  } finally { session.close(); }
});
