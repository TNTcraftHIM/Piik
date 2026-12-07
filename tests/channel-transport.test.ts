import * as browserDiagnostics from "../src/client/lib/debug";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelTransport } from "../src/client/channel/transport";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function track(kind: "audio" | "video"): MediaStreamTrack {
  return { kind, readyState: "live", clone: () => track(kind), stop: vi.fn() } as unknown as MediaStreamTrack;
}

function setup() {
  vi.stubGlobal("MediaStream", class {
    readonly id = crypto.randomUUID();
    constructor(private tracks: MediaStreamTrack[] = []) {}
    getTracks() { return [...this.tracks]; }
    addTrack(track: MediaStreamTrack) { this.tracks.push(track); }
    removeTrack(track: MediaStreamTrack) { this.tracks = this.tracks.filter(current => current !== track); }
  });
  const add = vi.fn((track: MediaStreamTrack, init: RTCRtpTransceiverInit) => ({
    sender: { track, setStreams() {}, async replaceTrack(next: MediaStreamTrack) { this.track = next; }, stream: init.streams![0], getParameters: () => ({ encodings: [] }) },
    receiver: { track: { kind: track.kind } }, currentDirection: init.direction, setCodecPreferences: vi.fn(),
    stop() { this.currentDirection = "stopped"; this.sender.track = null!; },
  }));
  vi.stubGlobal("RTCPeerConnection", class extends EventTarget {
    signalingState = "stable";
    localDescription?: RTCSessionDescriptionInit;
    addTransceiver = add;
    getTransceivers() { return add.mock.results.map(result => result.value); }
    getSenders() { return this.getTransceivers().map(value => value.sender); }
    getReceivers() { return this.getTransceivers().map(value => value.receiver); }
    removeTrack(sender: { track: MediaStreamTrack | null }) { sender.track = null; }
    async setRemoteDescription() {}
    async createAnswer() { return { type: "answer", sdp: "answer" }; }
    async setLocalDescription(value: RTCSessionDescriptionInit) { this.localDescription = value; }
    async createOffer() { throw new DOMException("local offer refused", "OperationError"); }
    close() {}
  });
  const send = vi.fn(), failed = vi.fn(), outgoingFailed = vi.fn();
  const warning = vi.spyOn(browserDiagnostics, "debugError");
  const transport = new ChannelTransport({ polite: true, iceServers: [], send, receive() {}, connected() {}, roomData() {}, failed, outgoingFailed });
  return { add, send, failed, outgoingFailed, warning, transport };
}

// A refused offer names the senders it carried and no others. The screen goes on with what it had while its
// picture is live, and fails as a whole, releasing every sender once, when no picture is left.
test.each([["no picture", false], ["a live picture and its sound", true]] as const)("a refused offer leaves a screen that had %s", async (_, establishedPicture) => {
  const { add, send, failed, outgoingFailed, warning, transport } = setup();
  const picture = track("video"), audio = track("audio");
  const source = new MediaStream(establishedPicture ? [picture, audio] : [audio]);
  const outputs = new Map([["screen", { kind: "screen" as const, stream: source }]]);
  try {
    transport.setOutgoing(outputs);
    transport.signal({ exchangeId: "established", description: { type: "offer", sdp: "offer" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ exchangeId: "established" })));
    const report = JSON.parse(await browserDiagnostics.exportBrowserDebug());
    const applied = report.events.findLast((record: { event: string }) => record.event === "description-applied");
    expect(applied.details).toMatchObject({ sdpType: "offer", exchangeId: "established",
      transceivers: expect.arrayContaining([expect.objectContaining({ kind: "audio", currentDirection: "sendonly" })]) });
    const wrapper = add.mock.calls[0][1].streams![0];
    const established = transport.pc.getSenders().filter(sender => sender.track);

    const addition = establishedPicture ? track("audio") : picture;
    source.addTrack(addition);
    transport.setOutgoing(outputs);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("webrtc", "local-offer-failed", expect.any(DOMException), expect.objectContaining({ flows: ["screen"] })));

    expect(transport.pc.getSenders().filter(sender => sender.track)).toEqual(establishedPicture ? established : []);
    expect(wrapper.getTracks()).toEqual(establishedPicture ? [picture, audio] : []);
    expect(outgoingFailed.mock.calls).toEqual(establishedPicture ? [] : [["screen"]]);
    expect(failed).not.toHaveBeenCalled();
    for (const sourceTrack of source.getTracks()) expect(sourceTrack.stop).not.toHaveBeenCalled();
    expect(transport.setOutgoing(new Map())).toBe(establishedPicture);
  } finally { transport.close(); }
});

test("a refused companion attach preserves the picture", async () => {
  const { add, transport, outgoingFailed } = setup();
  const picture = track("video"), rejected = track("audio");
  const source = new MediaStream([picture]);
  const outputs = new Map([["screen", { kind: "screen" as const, stream: source }]]);
  try {
    transport.setOutgoing(outputs);
    source.addTrack(rejected);
    add.mockImplementationOnce(() => { throw new Error("attach refused"); });
    transport.setOutgoing(outputs);
    const report = JSON.parse(await browserDiagnostics.exportBrowserDebug());
    const applied = report.events.findLast((record: { event: string }) => record.event === "description-applied");
    expect(applied.details).toMatchObject({ sdpType: "offer", exchangeId: "established",
      transceivers: expect.arrayContaining([expect.objectContaining({ kind: "audio", currentDirection: "sendonly" })]) });
    const wrapper = add.mock.calls[0][1].streams![0];
    expect(wrapper.getTracks()).toEqual([picture]);
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("retiring one output stops only its send-only sections and a new output gets a fresh sender", () => {
  const { add, transport } = setup();
  const video = track("video"), audio = track("audio"), sibling = track("video");
  const output = { kind: "screen" as const, stream: new MediaStream([video, audio]) };
  const outputs = new Map([["old", output], ["sibling", { kind: "screen" as const, stream: new MediaStream([sibling]) }]]);
  try {
    transport.setOutgoing(outputs);
    const [oldVideo, oldAudio, live] = add.mock.results.map(result => result.value);
    expect(add.mock.calls.map(([, init]) => init.direction)).toEqual(["sendonly", "sendonly", "sendonly"]);
    outputs.delete("old");
    expect(transport.setOutgoing(outputs)).toBe(true);
    expect([oldVideo.currentDirection, oldAudio.currentDirection, live.currentDirection]).toEqual(["stopped", "stopped", "sendonly"]);
    outputs.set("new", output);
    transport.setOutgoing(outputs);
    const [newVideo, newAudio] = add.mock.results.slice(3).map(result => result.value);
    expect(newVideo.sender).not.toBe(oldVideo.sender);
    expect(newAudio.sender).not.toBe(oldAudio.sender);
    expect(live.sender.track).not.toBeNull();
    expect(video.stop).not.toHaveBeenCalled();
    expect(audio.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("manual H264 with no local FMTP uses the existing single-family offer", async () => {
  const { add, outgoingFailed, transport } = setup();
  const h264 = { mimeType: "video/H264", clockRate: 90000 };
  const vp8 = { mimeType: "video/VP8", clockRate: 90000 };
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [vp8, h264] }) });
  try {
    transport.setOutgoing(new Map([["screen", {
      kind: "screen", stream: new MediaStream([track("video")]), codec: { primary: "h264", vp8Fallback: false },
    }]]));
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.results[0].value.setCodecPreferences).toHaveBeenCalledWith([h264]);
    expect(outgoingFailed).not.toHaveBeenCalled();
    expect(await transport.configureVideoCodec("screen", "vp8")).toEqual(["refused"]);
  } finally { transport.close(); }
});

test("a screen's sender vouches for a window that bandwidth reduced throughout under its ceiling", async () => {
  const { add, transport } = setup();
  const report = (timestamp: number, reason: string, targetBitrate: number, seconds: Record<string, number>) => new Map([["video", {
    id: "video", type: "outbound-rtp", kind: "video", timestamp, targetBitrate, qualityLimitationReason: reason,
    qualityLimitationDurations: { none: 0, bandwidth: 0, cpu: 0, other: 0, ...seconds },
  }]]) as unknown as RTCStatsReport;
  try {
    const screen = { kind: "screen" as const, stream: new MediaStream([track("video")]) };
    transport.setOutgoing(new Map([["screen", screen]]));
    const sender = add.mock.results[0].value.sender as unknown as { getStats(): Promise<RTCStatsReport>; getParameters(): unknown };
    sender.getParameters = () => ({ encodings: [{ maxBitrate: 4_000_000 }] });
    Object.assign(transport.pc, { connectionState: "connected" });
    const window = (...row: Parameters<typeof report>) => { sender.getStats = async () => report(...row); return transport.screenLimited("screen"); };
    // The first reading has no window to measure.
    expect(await window(1_000, "none", 4_000_000, { none: 5 })).toBeNull();
    expect(await window(2_000, "none", 4_000_000, { none: 6 })).toEqual([1_000, 2_000, false]);
    // An allocation that crossed its ceiling inside a reduced window cannot tell, and under it at both ends is limited.
    expect(await window(3_000, "bandwidth", 1_500_000, { none: 6, bandwidth: 1 })).toBeNull();
    expect(await window(4_000, "bandwidth", 1_500_000, { none: 6, bandwidth: 2 })).toEqual([3_000, 4_000, true]);
    // The same report read again closes no other window.
    expect(await window(4_000, "bandwidth", 1_500_000, { none: 6, bandwidth: 2 })).toEqual([3_000, 4_000, true]);
    // Reduced at its ceiling, the picture is held by the sharer's setting, and reduced for CPU by the encoder.
    expect(await window(5_000, "bandwidth", 4_000_000, { none: 6, bandwidth: 3 })).toBeNull();
    expect(await window(6_000, "bandwidth", 4_000_000, { none: 6, bandwidth: 4 })).toEqual([5_000, 6_000, false]);
    expect(await window(7_000, "cpu", 1_500_000, { none: 6, bandwidth: 4, cpu: 1 })).toEqual([6_000, 7_000, false]);
    // A window that changed its reason cannot tell.
    expect(await window(8_000, "bandwidth", 1_500_000, { none: 6.5, bandwidth: 4.5, cpu: 1 })).toBeNull();
    // A window covers only time the copy was sent: a pause begins the readings again.
    for (const paused of [true, false]) transport.setOutgoing(new Map([["screen", { ...screen, paused }]]));
    expect(await window(9_000, "bandwidth", 1_500_000, { none: 6.5, bandwidth: 5.5, cpu: 1 })).toBeNull();
    expect(await window(10_000, "bandwidth", 1_500_000, { none: 6.5, bandwidth: 6.5, cpu: 1 })).toEqual([9_000, 10_000, true]);
    expect(await transport.screenLimited("voice")).toBeNull();
  } finally { transport.close(); }
});

test("a statistics completion after pause is not a current limitation window", async () => {
  const { add, transport } = setup();
  const source = new MediaStream([track("video")]);
  const report = (time: number, limited: number) => new Map([["video", {
    id: "video", type: "outbound-rtp", kind: "video", timestamp: time, targetBitrate: 1_000_000,
    qualityLimitationReason: "bandwidth", qualityLimitationDurations: { none: 0, cpu: 0, other: 0, bandwidth: limited },
  }]]) as unknown as RTCStatsReport;
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: source }]]));
    Object.assign(transport.pc, { connectionState: "connected" });
    const sender = add.mock.results[0].value.sender as unknown as RTCRtpSender;
    sender.getParameters = () => ({ encodings: [{ maxBitrate: 4_000_000 }] } as RTCRtpSendParameters);
    sender.getStats = async () => report(1000, 1);
    expect(await transport.screenLimited("screen")).toBeNull();
    let finish!: (value: RTCStatsReport) => void;
    sender.getStats = () => new Promise(resolve => { finish = resolve; });
    const reading = transport.screenLimited("screen");
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: source, paused: true }]]));
    finish(report(2000, 2));
    const result = await reading;
    expect(result).toBeNull();
  } finally { transport.close(); }
});

test("replacing the source starts a new limitation interval on the retained sender", async () => {
  const { add, transport } = setup();
  const report = (time: number, limited: number) => new Map([["video", {
    id: "video", type: "outbound-rtp", kind: "video", timestamp: time, targetBitrate: 1_000_000,
    qualityLimitationReason: "bandwidth", qualityLimitationDurations: { none: 0, cpu: 0, other: 0, bandwidth: limited },
  }]]) as unknown as RTCStatsReport;
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([track("video")]) }]]));
    Object.assign(transport.pc, { connectionState: "connected" });
    const sender = add.mock.results[0].value.sender as unknown as RTCRtpSender;
    sender.getParameters = () => ({ encodings: [{ maxBitrate: 4_000_000 }] } as RTCRtpSendParameters);
    sender.getStats = async () => report(1000, 1);
    expect(await transport.screenLimited("screen")).toBeNull();
    const previousTrack = sender.track;
    const replacement = track("video");
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([replacement]) }]]));
    await vi.waitFor(() => expect(sender.track).not.toBe(previousTrack));
    sender.getStats = async () => report(2000, 2);
    const result = await transport.screenLimited("screen");
    expect(result).toBeNull();
  } finally { transport.close(); }
});
