import { SCREEN_PREPARE_MS } from "../src/shared/core-limits";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelMedia } from "../src/client/channel/media";
import type { ChannelSnapshot } from "../src/client/channel/protocol";
import type { ChannelTransport, OutgoingMedia } from "../src/client/channel/transport";
import { automaticVideoCodecPreference, manualVideoCodecPreference, type BrowserVideoCodecPreference, type SenderVideoCodec } from "../src/client/webrtc/video-codec";
import { preferredVideoCodecForTrack, verifyManualVideoCodec } from "../src/client/webrtc/video-codec-preflight";

type Options = ConstructorParameters<typeof ChannelTransport>[0];
const { transports, change } = vi.hoisted(() => ({
  transports: new Map<string, { options: Options; outgoing: ReadonlyMap<string, OutgoingMedia> }>(),
  change: vi.fn<ChannelTransport["configureVideoCodec"]>(),
}));
vi.mock("../src/client/channel/transport", () => ({
  ChannelTransport: class {
    constructor(readonly options: Options) { transports.set(options.identity!.pairId, this); }
    outgoing = new Map<string, OutgoingMedia>();
    setOutgoing(outgoing: Map<string, OutgoingMedia>) { this.outgoing = outgoing; return false; }
    negotiatedRelayCodec(flowId: string, stream: MediaStream) {
      const current = this.outgoing.get(flowId);
      return current?.stream === stream ? current.codec : undefined;
    }
    followRelayAuto(_id: string, _stream: MediaStream, target: BrowserVideoCodecPreference) { return target; }
    configureVideoCodec = change;
    setRooms() {}
    setInputEnabled() {}
    isRoomDataReady() { return false; }
    hasRemoteStream() { return true; }
    remoteStreamState() { return "current"; }
    afterRemoteTracks(check: () => void) { check(); }
    frameBaseline() {}
    pc = { connectionState: "connected", getReceivers: () => [receiver] };
    close() { return false; }
  },
}));
vi.mock("../src/client/webrtc/video-codec-preflight", () => ({
  preferredVideoCodecForTrack: vi.fn(async () => "h264"), verifyManualVideoCodec: vi.fn(async () => {}),
}));
const track = Object.assign(new EventTarget(), { id: "picture", readyState: "live", kind: "video", stop: vi.fn() });
function decoded(framesDecoded: number, mimeType?: string) {
  const row = { id: "v", type: "inbound-rtp", kind: "video", framesDecoded, trackIdentifier: track.id, codecId: "format" };
  const report = new Map<string, unknown>([[row.id, row]]);
  if (mimeType) report.set("format", { type: "codec", mimeType });
  return report;
}
const receiver = { track, getStats: vi.fn(async () => decoded(1)) };
const stream = (video = track) => Object.assign(new EventTarget(), {
  getVideoTracks: () => [video], getTracks: () => [video], getAudioTracks: () => [],
}) as unknown as MediaStream;
const previous = automaticVideoCodecPreference("h264");
const manual = manualVideoCodecPreference("h265");
async function codecEvents(name: string) {
  const { events } = JSON.parse(await exportBrowserDebug());
  return events.filter((row: { event: string }) => row.event === name);
}
function setup(watching = false) {
  let visible: MediaStream | undefined;
  change.mockResolvedValue(["applied"]);
  const send = vi.fn(), media = new ChannelMedia(send, streams => { visible = streams.get("screen"); });
  const update = (ids: string[], relay = false, strictCodec?: SenderVideoCodec, candidate?: string) => {
    const flow = (id: string) => ({ id, publicationId: "screen", selected: id !== candidate, inputFlowId: relay ? "up" : null });
    media.update("me", {
      channel: { rooms: [] }, subscriptions: watching || (ids.length === 1 && ids[0] === "up") ? ["screen"] : [], iceServers: [],
      publications: [{ id: "screen", kind: "screen", audience: [], videoSettings: { strictCodec } }],
      pairs: ids.map(id => ({ id, peerId: id, rooms: [], incoming: id === "up" ? [flow(id)] : [],
        outgoing: id === "up" ? [] : [flow(id)] })),
    } as unknown as ChannelSnapshot);
  };
  const output = (id: string) => transports.get(id)?.outgoing.get(id);
  return { media, update, output, send, visible: () => visible };
}
function setupRelay(viewer?: "watching") {
  vi.stubGlobal("MediaStream", class extends EventTarget { getAudioTracks() { return []; } });
  vi.stubGlobal("document", { body: { append() {} }, createElement: () => ({ play: async () => {}, pause() {}, remove() {} }) });
  return setup(viewer === "watching");
}
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); transports.clear(); });

test.each(["refused", "rejected", "publish"] as const)("a %s codec edit restores applied outputs before releasing a new viewer", async failure => {
  const { media, update, output } = setup();
  media.setLocal("screen", stream(), undefined, previous);
  update(["a", "b"]);
  const publish = vi.fn(async () => { throw new Error("publish_failed"); });
  let finish!: () => void;
  change.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(["applied"]); }));
  if (failure === "refused") change.mockResolvedValueOnce(["not-negotiated"]);
  if (failure === "rejected") change.mockRejectedValueOnce(new Error("sender_failed"));
  try {
    const pending = media.configureLocalCodec("screen", manual, publish);
    update(["a", "b", "late"]);
    expect(output("late")).toBeUndefined();
    expect(output("a")?.codec).toEqual(previous);
    finish();
    await expect(pending).rejects.toThrow(failure === "publish" ? "publish_failed" :
      failure === "rejected" ? "sender_failed" : "capture_codec_not_negotiated");
    expect(publish).toHaveBeenCalledTimes(failure === "publish" ? 1 : 0);
    expect(change).toHaveBeenCalledWith("a", "h265", false, true, expect.any(AbortSignal));
    expect(change).toHaveBeenCalledWith("a", "h264", true, false, expect.any(AbortSignal));
    expect(output("late")?.codec).toEqual(previous);
    expect(output("b")?.codec).toEqual(previous);
  } finally { media.reset(); }
});

test.each(["commit", "rollback"] as const)("Auto after a viewer refused AV1: %s", async outcome => {
  const { media, update, output } = setup();
  const av1 = manualVideoCodecPreference("av1"), auto = automaticVideoCodecPreference("h264");
  media.setLocal("screen", stream(), undefined, av1);
  update(["b", "c"], false, "av1");
  // C's answer stopped its video section. Only B has a sender to change or restore.
  transports.get("c")!.options.outgoingUnsupported?.("c");
  change.mockImplementation(async id => id === "c" ? [] : ["applied" as const]);
  const publish = vi.fn(async () => {
    update(["b", "c", "d"], false, "av1");
    expect(output("d")).toBeUndefined();
    expect(output("b")?.codec).toEqual(av1);
    if (outcome === "rollback") throw new Error("publish_failed");
  });
  try {
    const edit = media.configureLocalCodec("screen", auto, publish);
    if (outcome === "rollback") await expect(edit).rejects.toThrow("publish_failed");
    else await edit;
    expect(publish).toHaveBeenCalledOnce();
    const lifetime = change.mock.calls[0][4];
    expect(lifetime?.aborted).toBe(false);
    expect(change).toHaveBeenCalledWith("b", "h264", true, false, lifetime);
    expect(change).toHaveBeenCalledWith("c", "h264", true, false, lifetime);
    expect(change).toHaveBeenCalledTimes(outcome === "rollback" ? 3 : 2);
    if (outcome === "rollback") expect(change).toHaveBeenLastCalledWith("b", "av1", false, true, lifetime);
    for (const id of ["b", "c", "d"]) expect(output(id)?.codec).toEqual(outcome === "rollback" ? av1 : auto);
  } finally { media.reset(); }
});

test("a single flow with mixed sender results also restores its applied encoder", async () => {
  const { media, update, output } = setup();
  media.setLocal("screen", stream(), undefined, previous);
  update(["a"]);
  change.mockResolvedValueOnce(["applied", "refused"]);
  try {
    await expect(media.configureLocalCodec("screen", manual)).rejects.toThrow("capture_codec_not_negotiated");
    expect(change).toHaveBeenLastCalledWith("a", "h264", true, false, expect.any(AbortSignal));
    expect(output("a")?.codec).toEqual(previous);
  } finally { media.reset(); }
});

test("a new viewer starts with the committed codec and a concurrent edit cannot replace it", async () => {
  const { media, update, output } = setup();
  media.setLocal("screen", stream(), undefined, previous);
  update(["a"]);
  let finish!: () => void;
  const pending = media.configureLocalCodec("screen", manual, () => new Promise(resolve => { finish = resolve; }));
  try {
    await vi.waitFor(() => expect(finish).toBeDefined());
    update(["a", "late"]);
    expect(output("late")).toBeUndefined();
    await expect(media.configureLocalCodec("screen", previous)).rejects.toThrow("operation_pending");
    finish();
    await pending;
    for (const id of ["a", "late"]) expect(output(id)?.codec).toEqual(manual);
  } finally { media.reset(); }
});

test.each(["source", "pair"] as const)("a late codec failure never restores over a replacement %s", async replacement => {
  const { media, update, output } = setup();
  media.setLocal("screen", stream(), undefined, previous);
  update(["a"]);
  let reject!: (error: Error) => void;
  const pending = media.configureLocalCodec("screen", manual, () => new Promise((_, fail) => { reject = fail; }));
  try {
    await vi.waitFor(() => expect(reject).toBeDefined());
    const next = manualVideoCodecPreference("vp8");
    if (replacement === "source") media.setLocal("screen", stream(), undefined, next);
    else { update([]); update(["a"]); }
    expect(change.mock.calls[0][4]?.aborted).toBe(replacement === "source");
    reject(new Error("publish_failed"));
    await expect(pending).rejects.toThrow("publish_failed");
    expect(change).toHaveBeenCalledOnce();
    expect(output("a")?.codec).toEqual(replacement === "source" ? next : previous);
  } finally { media.reset(); }
});

test("codec refusal is scoped to the current pair and distinguishes unconfirmed video from an unsupported family", () => {
  const { media, update, send } = setup();
  try {
    update(["a"]);
    const old = transports.get("a")!.options;
    update([]); update(["a"]);
    old.outgoingUnsupported?.("a", "av1");
    old.outgoingFailed?.("a");
    expect(send).not.toHaveBeenCalled();
    const current = transports.get("a")!.options;
    for (const family of ["h264", "vp8", "av1", "h265", undefined] as const) current.outgoingUnsupported?.("a", family);
    current.outgoingFailed?.("a");
    expect(send.mock.calls.map(([command]) => command.state)).toEqual([
      "codec_unsupported_h264", "codec_unsupported_vp8", "codec_unsupported_av1", "codec_unsupported_hevc", "video_unavailable", "failed",
    ]);
  } finally { media.reset(); }
});

test("a strict viewer judges only the advancing row of its own track, never a stale codec or missing evidence", async () => {
  const { media, update, send } = setup();
  vi.useFakeTimers();
  const frames = stream();
  try {
    update(["up"], false, "av1");
    const report = decoded(0, "video/VP8");
    report.set("other", { id: "other", type: "inbound-rtp", kind: "video", trackIdentifier: "other", framesDecoded: 9, codecId: "format" });
    receiver.getStats.mockResolvedValue(report);
    transports.get("up")!.options.receive("up", frames);
    media.screenPresentation("up", frames, "shown");
    await vi.advanceTimersByTimeAsync(200);
    receiver.getStats.mockResolvedValue(decoded(1));
    await vi.advanceTimersByTimeAsync(100);
    receiver.getStats.mockResolvedValue(decoded(1, "video/VP8"));
    await vi.advanceTimersByTimeAsync(200);
    expect(send).not.toHaveBeenCalled();
    expect(media.receiveStage("screen", true)?.step).not.toBe("ready");
    const fresh = decoded(1, "video/VP8");
    fresh.set("new", { id: "new", type: "inbound-rtp", kind: "video", trackIdentifier: track.id, framesDecoded: 1, codecId: "av1" });
    fresh.set("av1", { type: "codec", mimeType: "video/AV1" });
    receiver.getStats.mockResolvedValue(fresh);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "flow_state", flowId: "up", pairId: "up", state: "decoded" });
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each([true, false])("a live codec lock waits for buffered frames to drain, then checks the advancing codec (switched=%s)", async switched => {
  const { media, update, send } = setup();
  vi.useFakeTimers();
  try {
    update(["up"]);
    receiver.getStats.mockResolvedValue(decoded(20, "video/H264"));
    transports.get("up")!.options.receive("up", stream());
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ state: "decoded" }));
    send.mockClear();
    update(["up"], false, "av1");
    await vi.advanceTimersByTimeAsync(0);
    receiver.getStats.mockResolvedValue(decoded(24, "video/H264"));
    await vi.advanceTimersByTimeAsync(100);
    expect(send).not.toHaveBeenCalled();
    if (!switched) {
      await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS);
      expect(send).not.toHaveBeenCalled();
    }
    receiver.getStats.mockResolvedValue(decoded(28, switched ? "video/AV1" : "video/H264"));
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: switched ? "decoded" : "video_unavailable" }));
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["av1", undefined] as const)("a pending %s edit can return to the earlier lock", async pending => {
  const { media, update, send } = setup();
  vi.useFakeTimers();
  try {
    update(["up"], false, "h264");
    receiver.getStats.mockResolvedValue(decoded(20, "video/H264"));
    transports.get("up")!.options.receive("up", stream());
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ state: "decoded" }));
    send.mockClear();

    update(["up"], false, pending);
    await vi.advanceTimersByTimeAsync(100);
    update(["up"], false, "h264");
    await vi.advanceTimersByTimeAsync(0);
    receiver.getStats.mockResolvedValue(decoded(21, "video/AV1"));
    await vi.advanceTimersByTimeAsync(100);
    expect(send).not.toHaveBeenCalled();
    receiver.getStats.mockResolvedValue(decoded(22, "video/H264"));
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "decoded" }));
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["wrapper", "receiver"] as const)("a new %s during a lock change cannot restart the window", async mode => {
  const { media, update, send } = setup();
  vi.useFakeTimers();
  try {
    update(["up"]);
    receiver.getStats.mockResolvedValue(decoded(20, "video/H264"));
    const peer = transports.get("up")!;
    peer.options.receive("up", stream());
    await vi.advanceTimersByTimeAsync(100);
    send.mockClear();
    update(["up"], false, "av1");
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS - 200);
    const video = mode === "wrapper" ? track : Object.assign(new EventTarget(), {
      id: track.id, readyState: "live", kind: "video", stop: vi.fn(),
    });
    if (mode === "receiver") {
      const next = { ...receiver, track: video };
      vi.spyOn((peer as unknown as ChannelTransport).pc, "getReceivers").mockReturnValue([next as unknown as RTCRtpReceiver]);
    }
    peer.options.receive("up", stream(video));
    await vi.advanceTimersByTimeAsync(0);
    receiver.getStats.mockResolvedValue(decoded(21, "video/H264"));
    await vi.advanceTimersByTimeAsync(100);
    if (mode === "wrapper") {
      expect(send).not.toHaveBeenCalled();
      receiver.getStats.mockResolvedValue(decoded(22, "video/H264"));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "video_unavailable" }));
  } finally { media.reset(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

test.each(["h265", "auto"] as const)("leaving AV1 for %s retires the pending sample and re-baselines the same track", async next => {
  const { media, update, send } = setup();
  vi.useFakeTimers();
  let finish!: (report: ReturnType<typeof decoded>) => void;
  const stale = new Promise<ReturnType<typeof decoded>>(resolve => { finish = resolve; });
  try {
    update(["up"], false, "av1");
    receiver.getStats.mockReturnValueOnce(stale).mockResolvedValue(decoded(9, "video/VP8"));
    transports.get("up")!.options.receive("up", stream());
    update(["up"], false, next === "auto" ? undefined : next);
    await vi.advanceTimersByTimeAsync(0);
    finish(decoded(12, next === "auto" ? "video/AV1" : "video/H264"));
    await vi.advanceTimersByTimeAsync(300);
    expect(send).not.toHaveBeenCalled();
    receiver.getStats.mockResolvedValue(decoded(10, next === "auto" ? "video/H264" : "video/H265"));
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: "flow_state", flowId: "up", pairId: "up", state: "decoded" });
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["av1", "h265"] as const)("unlocking a healthy %s relay keeps the picture but admits new viewers only in Auto", async family => {
  const { media, update, send, output } = setupRelay();
  vi.useFakeTimers();
  const picture = stream();
  let settle!: () => void;
  vi.mocked(preferredVideoCodecForTrack).mockImplementationOnce(() => new Promise(resolve => { settle = () => resolve("h264"); }));
  try {
    receiver.getStats.mockResolvedValue(decoded(20, "video/" + family));
    update(["up", "a"], true, family);
    transports.get("up")!.options.receive("up", picture);
    await vi.advanceTimersByTimeAsync(100);
    expect(output("a")?.stream).toBe(picture);
    expect(output("a")?.codec).toEqual(manualVideoCodecPreference(family));
    send.mockClear();

    // No new frame arrives. The old input remains usable, without claiming a new decode.
    update(["up", "a", "b"], true);
    await vi.advanceTimersByTimeAsync(100);
    expect(preferredVideoCodecForTrack).toHaveBeenCalledOnce();
    expect(output("a")?.stream).toBe(picture);
    expect(output("a")?.codec).toEqual(manualVideoCodecPreference(family));
    expect(output("b")?.stream).toBeNull();
    expect(send).not.toHaveBeenCalled();
    settle();
    await vi.advanceTimersByTimeAsync(50);
    for (const id of ["a", "b"]) {
      expect(output(id)?.stream).toBe(picture);
      expect(output(id)?.codec).toEqual(automaticVideoCodecPreference("h264"));
    }
    receiver.getStats.mockResolvedValue(decoded(21, "video/H264"));
    update(["up", "a", "b"], true);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).not.toHaveBeenCalled();
    expect(preferredVideoCodecForTrack).toHaveBeenCalledOnce();
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["trial", "disconnected", "relocked", "withdrawn"] as const)("a relay cannot borrow a stale Auto decision (%s)", async scenario => {
  const { media, update, send, output } = setupRelay();
  vi.useFakeTimers();
  let settle!: () => void;
  vi.mocked(preferredVideoCodecForTrack).mockImplementationOnce(() => new Promise(resolve => { settle = () => resolve("h264"); }));
  const peers = ["up", "child"];
  try {
    receiver.getStats.mockResolvedValue(decoded(20, "video/AV1"));
    update(peers, true, "av1");
    const upstream = transports.get("up")!;
    upstream.options.receive("up", stream());
    await vi.advanceTimersByTimeAsync(100);
    expect(output("child")?.stream).toBeTruthy();
    send.mockClear();
    if (scenario === "disconnected") Object.assign((upstream as unknown as ChannelTransport).pc, { connectionState: "disconnected" });
    update(peers, true, undefined, scenario === "trial" ? "up" : undefined);
    if (scenario === "relocked" || scenario === "withdrawn") {
      expect(preferredVideoCodecForTrack).toHaveBeenCalledOnce();
      const signal = vi.mocked(preferredVideoCodecForTrack).mock.calls[0][1];
      if (scenario === "relocked") update(peers, true, "h265");
      else update(["child"], true);
      expect(signal.aborted).toBe(true);
      settle();
    } else expect(preferredVideoCodecForTrack).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(output("child")?.stream).toBeNull();
    expect(send).not.toHaveBeenCalled();
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each([false, true])("a wrong decoded family is unavailable before display or re-encoding (relay=%s)", async relay => {
  const { media, update, send, output } = setupRelay();
  const ids = relay ? ["up", "child"] : ["up"];
  const frames = stream();
  try {
    const before = (await codecEvents("decoded-codec-mismatch")).length;
    update(ids, relay, "h265");
    receiver.getStats.mockResolvedValue(decoded(1, "video/H264"));
    transports.get("up")!.options.receive("up", frames);
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "flow_state", flowId: "up", pairId: "up", state: "video_unavailable",
    }));
    expect((await codecEvents("decoded-codec-mismatch")).slice(before)).toMatchObject([{
      details: { expected: "h265", observed: "h264" },
    }]);
    media.screenPresentation("up", frames, "shown");
    expect(media.receiveStage("screen", true)?.step).not.toBe("ready");
    expect(output("child")?.stream).toBeFalsy();
    expect(verifyManualVideoCodec).not.toHaveBeenCalled();
    update(ids, relay, "av1");
    receiver.getStats.mockResolvedValue(decoded(2, "video/AV1"));
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ state: "decoded" })));
    if (relay) await vi.waitFor(() => expect(output("child")?.stream).toBe(frames));
  } finally { media.reset(); }
});

test.each([
  ["av1", "video_codec_unsupported"],
  ["h265", "capture_codec_not_negotiated"],
  ["h265", "capture_unavailable"],
] as const)("a strict %s relay drops stale Auto and reports its local %s once per child", async (family, error) => {
  const { media, update, output, send } = setupRelay();
  let finish!: () => void;
  vi.mocked(preferredVideoCodecForTrack).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve("h264"); }));
  const peers = ["up", "a", "b"];
  let count = 0, mime = "video/VP8";
  receiver.getStats.mockImplementation(async () => decoded(++count, mime));
  try {
    update(peers, true);
    transports.get("up")!.options.receive("up", stream());
    await vi.waitFor(() => expect(preferredVideoCodecForTrack).toHaveBeenCalledOnce());
    mime = "video/" + family;
    update(peers, true, family);
    finish();
    await vi.waitFor(() => expect(output("a")?.stream).toBeTruthy());
    expect(verifyManualVideoCodec).toHaveBeenCalledOnce();
    for (const id of ["a", "b"]) expect(output(id)?.codec).toEqual(manualVideoCodecPreference(family));
    const other = family === "av1" ? "h265" : "av1";
    vi.mocked(verifyManualVideoCodec).mockRejectedValueOnce(new Error(error));
    mime = "video/" + other;
    update(peers, true, other);
    expect(output("a")?.stream).toBeNull();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(5));
    update(peers, true, other);
    expect(send.mock.calls.slice(3).map(([command]) => command)).toEqual(
      ["a", "b"].map(id => ({ type: "flow_state", pairId: id, flowId: id, state: "capacity_unavailable" })));
    expect(verifyManualVideoCodec).toHaveBeenCalledTimes(2);
    expect(track.stop).not.toHaveBeenCalled();
    expect(output("a")?.stream).toBeNull();
    update(peers, true);
    await vi.waitFor(() => expect(output("a")?.stream).toBeTruthy());
    expect(output("a")?.codec).toEqual(automaticVideoCodecPreference("h264"));
  } finally { media.reset(); }
});

test.each(["video_codec_unsupported", "capture_codec_not_negotiated"])("a relay caches %s and refuses each copy once", async error => {
  const { media, update, output, send } = setupRelay();
  vi.mocked(verifyManualVideoCodec).mockRejectedValueOnce(new Error(error));
  receiver.getStats.mockResolvedValue(decoded(1, "video/AV1"));
  const before = (await codecEvents("relay-encode-probe-failed")).length;
  const refused = () => send.mock.calls.flatMap(([cmd]) => cmd.type !== "flow_state" || cmd.flowId === "up" ? [] : [[cmd.flowId, cmd.state]]);
  vi.useFakeTimers();
  try {
    update(["up", "child"], true, "av1");
    transports.get("up")!.options.receive("up", stream());
    await vi.advanceTimersByTimeAsync(500);
    update(["up", "child"], true, "av1");
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS * 2);
    expect(refused()).toEqual([["child", "capacity_unavailable"]]);
    // The room can compare or assign this sender again: each new copy is answered, the encoder is not.
    update(["up", "next"], true, "av1");
    update(["up", "next", "candidate"], true, "av1", "candidate");
    update(["up", "next", "candidate"], true, "av1", "candidate");
    expect(refused()).toEqual(["child", "next", "candidate"].map(id => [id, "capacity_unavailable"]));
    for (const id of ["next", "candidate"]) expect(output(id)?.stream).toBeNull();
    // A reinstalled assignment must not inherit a retired peer's refusal.
    update(["up", "child"], true, "av1");
    update(["up", "child"], true, "av1");
    expect(refused().slice(3)).toEqual([["child", "capacity_unavailable"]]);
    expect((await codecEvents("relay-encode-probe-failed")).slice(before)).toMatchObject([{
      details: { requested: "av1" },
    }]);
    expect(verifyManualVideoCodec).toHaveBeenCalledOnce();
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["success", "timeout", "relock"])("new relay assignments share one retry after an AV1 probe timeout (%s)", async outcome => {
  const { media, update, output, send } = setupRelay();
  const timeout = () => new Error("capture_unavailable");
  let finish!: () => void;
  const probe = vi.mocked(verifyManualVideoCodec).mockRejectedValueOnce(timeout()).mockImplementationOnce(() =>
    new Promise<void>((resolve, reject) => { finish = () => outcome === "success" ? resolve() : reject(timeout()); }));
  let frames = 0, mime = "video/AV1";
  receiver.getStats.mockImplementation(async () => decoded(++frames, mime));
  const refused = () => send.mock.calls.flatMap(([cmd]) => cmd.type === "flow_state" && cmd.state === "capacity_unavailable" ? [cmd.flowId] : []);
  const input = stream(), peers = ["up", "child"], all = [...peers, "next", "candidate"];
  vi.useFakeTimers();
  try {
    update(peers, true, "av1");
    const upstream = transports.get("up")!;
    upstream.options.receive("up", input);
    await vi.advanceTimersByTimeAsync(500);
    update(peers, true, "av1");
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS * 2);
    expect(probe).toHaveBeenCalledOnce();
    expect(refused()).toEqual(["child"]);

    update([...peers, "next"], true, "av1");
    update(all, true, "av1", "candidate");
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(transports.get("up")).toBe(upstream);
    expect(refused()).toEqual(["child"]);
    for (const id of ["next", "candidate"]) expect(output(id)?.stream).toBeNull();
    const lock = outcome === "relock" ? "h265" : "av1";
    if (outcome === "relock") {
      mime = "video/H265";
      update(all, true, lock, "candidate");
      expect(probe.mock.calls[1][2].aborted).toBe(true);
    }
    finish();
    await vi.advanceTimersByTimeAsync(500);
    update(all, true, lock, "candidate");
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS * 2);
    expect(probe).toHaveBeenCalledTimes(outcome === "relock" ? 3 : 2);
    expect(refused()).toEqual(outcome === "timeout" ? ["child", "next", "candidate"] : ["child"]);
    expect(output("child")?.stream).toBe(outcome === "relock" ? input : null);
    for (const id of ["next", "candidate"]) {
      expect(output(id)?.stream).toBe(outcome === "timeout" ? null : input);
      if (outcome !== "timeout") expect(output(id)?.codec).toEqual(manualVideoCodecPreference(lock));
    }
    expect(track.stop).not.toHaveBeenCalled();
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["keep", "leave", "return", "late Auto", "settled"] as const)("relay demand %s while upstream stays watched", async action => {
  const { media, update, output, send, visible } = setupRelay("watching");
  const auto = action === "late Auto" || action === "settled";
  const probe = vi.mocked(verifyManualVideoCodec), automatic = vi.mocked(preferredVideoCodecForTrack);
  let finish!: () => void, frames = 0;
  if (!auto) probe.mockImplementationOnce(() => new Promise<void>((_, reject) => {
    finish = () => reject(new Error("capture_unavailable"));
  }));
  if (action === "late Auto") automatic.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve("vp8"); }));
  receiver.getStats.mockImplementation(async () => decoded(++frames, auto ? "video/H264" : "video/AV1"));
  const input = stream(), set = (...children: string[]) => update(["up", ...children], true, auto ? undefined : "av1");
  vi.useFakeTimers();
  try {
    set("old");
    const upstream = transports.get("up")!;
    upstream.options.receive("up", input);
    await vi.advanceTimersByTimeAsync(500);
    expect(auto ? automatic : probe).toHaveBeenCalledOnce();
    expect(visible()).toBe(input);
    if (action === "keep") {
      set("old", "sibling");
      set("sibling");
      expect(probe.mock.calls[0][2].aborted).toBe(false);
      expect(probe).toHaveBeenCalledOnce();
      return;
    }
    if (action === "settled") expect(output("old")?.stream).toBe(input);
    set();
    expect(transports.get("up")).toBe(upstream);
    expect(visible()).toBe(input);
    expect(track.stop).not.toHaveBeenCalled();
    if (action === "leave") { expect(probe.mock.calls[0][2].aborted).toBe(true); return; }
    if (action === "late Auto") { finish(); await vi.advanceTimersByTimeAsync(100); }
    set("new");
    if (action === "return") finish();
    await vi.advanceTimersByTimeAsync(500);
    const refused = send.mock.calls.some(([x]) => x.type === "flow_state" && x.flowId === "new" && x.state === "capacity_unavailable");
    expect({ refused, attached: output("new")?.stream === input, codec: output("new")?.codec?.primary })
      .toEqual({ refused: false, attached: true, codec: auto ? "h264" : "av1" });
    expect(auto ? automatic : probe).toHaveBeenCalledTimes(action === "settled" ? 1 : 2);
    expect(visible()).toBe(input);
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["current", "updating"] as const)("a refused child cannot keep an abandoned probe alive (%s)", async phase => {
  const { media, update, output, send, visible } = setupRelay("watching");
  const probe = vi.mocked(verifyManualVideoCodec);
  let rejectLate!: (reason: Error) => void;
  probe.mockRejectedValueOnce(new Error("capture_unavailable"))
    .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectLate = reject; }));
  receiver.getStats.mockResolvedValue(decoded(1, "video/AV1"));
  const input = stream(), set = (...children: string[]) => update(["up", ...children], true, "av1");
  const refusals = () => send.mock.calls.flatMap(([x]) => x.type === "flow_state" && x.state === "capacity_unavailable" ? [x.flowId] : []);
  vi.useFakeTimers();
  try {
    set("refused");
    transports.get("up")!.options.receive("up", input);
    await vi.advanceTimersByTimeAsync(500);
    expect(refusals()).toEqual(["refused"]);
    set("refused", "old");
    expect(probe).toHaveBeenCalledTimes(2);
    const up = transports.get("up")!;
    if (phase === "updating") Object.assign(up, { hasRemoteStream: () => false, remoteStreamState: () => "updating" });
    set("refused");
    expect(probe.mock.calls[1][2].aborted).toBe(true);
    Object.assign(up, { hasRemoteStream: () => true, remoteStreamState: () => "current" });
    set("refused", "new");
    rejectLate(new Error("capture_unavailable"));
    await vi.advanceTimersByTimeAsync(100);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(refusals()).toEqual(["refused"]);
    expect(output("new")?.stream).toBe(input);
    expect(visible()).toBe(input);
  } finally { media.reset(); vi.useRealTimers(); }
});

test.each(["last leaves", "takeover", "same track ID", "withdrawn", "trial only", "new track ID"] as const)(
  "a relay probe follows the input through a remote track gap (%s)", async scenario => {
    const { media, update, output, send } = setupRelay("watching");
    const probe = vi.mocked(verifyManualVideoCodec);
    let finish!: () => void, frames = 0;
    probe.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    receiver.getStats.mockImplementation(async () => decoded(++frames, "video/AV1"));
    const input = stream(), set = (...children: string[]) => update(["up", ...children], true, "av1");
    vi.useFakeTimers();
    try {
      set("old");
      const up = transports.get("up")!;
      up.options.receive("up", input);
      await vi.advanceTimersByTimeAsync(200);
      expect(probe).toHaveBeenCalledOnce();
      const signal = probe.mock.calls[0][2];
      let gap = true;
      Object.assign(up, { hasRemoteStream: () => !gap, remoteStreamState: () => gap ? "updating" : "current" });
      set("old");
      if (scenario === "last leaves") { vi.stubGlobal("document", undefined); set(); }
      if (scenario === "takeover") set("new");
      if (scenario === "withdrawn") update(["old"], true, "av1");
      if (scenario === "trial only") update(["up", "trial"], true, "av1", "trial");
      if (scenario === "new track ID" || scenario === "same track ID") {
        gap = false;
        const next = Object.assign(new EventTarget(), { ...track, id: scenario === "same track ID" ? track.id : "new-track", stop: vi.fn() });
        const different = stream(next);
        const replacement = { track: next, getStats: async () => new Map<string, unknown>([
          ["v2", { id: "v2", type: "inbound-rtp", kind: "video", trackIdentifier: next.id, framesDecoded: 1, codecId: "format" }],
          ["format", { type: "codec", mimeType: "video/AV1" }],
        ]) };
        Object.assign((up as unknown as ChannelTransport).pc, { getReceivers: () => [replacement] });
        up.options.receive("up", different);
        await vi.advanceTimersByTimeAsync(300);
        expect(output("old")?.stream).toBe(different);
      }
      expect(signal.aborted).toBe(scenario !== "takeover" && scenario !== "trial only");
      gap = false;
      finish();
      await vi.advanceTimersByTimeAsync(100);
      if (scenario === "takeover") expect(output("new")?.stream).toBe(input);
      if (scenario === "trial only") expect(output("trial")?.stream).toBe(input);
      expect(probe).toHaveBeenCalledTimes(scenario === "same track ID" || scenario === "new track ID" ? 2 : 1);
      expect(send.mock.calls.some(([c]) => c.state === "capacity_unavailable")).toBe(false);
    } finally { media.reset(); vi.useRealTimers(); }
  });
