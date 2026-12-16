import * as browserDiagnostics from "../src/client/lib/debug";
import { afterEach, expect, test, vi } from "vitest";
import type { ChannelSignal, PictureSignal } from "../src/client/channel/protocol";
import { ChannelTransport, configuredScreenCopyCost } from "../src/client/channel/transport";
import * as encodingOutput from "../src/client/media/browser-encoding-output";
import { BrowserEncodingPool, type BrowserPooledSender } from "../src/client/media/browser-encoding-pool";
import { BrowserEncodingProducer } from "../src/client/media/browser-encoding-producer";
import { videoQualitySettingsEqual, type VideoSenderProfile } from "../src/client/media/quality";
import { automaticVideoCodecPreference, manualVideoCodecPreference, type BetterVideoCodec, type BrowserVideoCodecPreference } from "../src/client/webrtc/video-codec";
import { preferredVideoCodecForTrack } from "../src/client/webrtc/video-codec-preflight";
import { SCREEN_PREPARE_MS } from "../src/shared/core-limits";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function track(kind: "audio" | "video"): MediaStreamTrack {
  return { kind, readyState: "live", clone: () => track(kind), stop: vi.fn(), getSettings: () => ({}), applyConstraints: vi.fn(async () => undefined) } as unknown as MediaStreamTrack;
}

/** A connection that negotiates what it is asked: a sender reads back its encodings and every codec the page knows. */
function setup(offers = false, viewer: Partial<ConstructorParameters<typeof ChannelTransport>[0]> = {}) {
  vi.stubGlobal("MediaStream", class {
    readonly id = crypto.randomUUID();
    constructor(private tracks: MediaStreamTrack[] = []) {}
    getTracks() { return [...this.tracks]; }
    getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
    getAudioTracks() { return this.tracks.filter(track => track.kind === "audio"); }
    addTrack(track: MediaStreamTrack) { this.tracks.push(track); }
    removeTrack(track: MediaStreamTrack) { this.tracks = this.tracks.filter(current => current !== track); }
  });
  const add = vi.fn((media: MediaStreamTrack | "video", init: RTCRtpTransceiverInit) => {
    let parameters: Omit<RTCRtpSendParameters, "codecs" | "headerExtensions" | "rtcp" | "transactionId"> = { encodings: init.sendEncodings ?? [] };
    const transceiver = {
      sender: { track: typeof media === "string" ? null : media, setStreams() {}, async replaceTrack(next: MediaStreamTrack) { this.track = next; }, stream: init.streams?.[0],
        createEncodedStreams: () => ({ readable: new ReadableStream(), writable: new WritableStream() }),
        getParameters: () => ({ ...parameters, encodings: parameters.encodings.map(encoding => ({ ...encoding })), codecs: globalThis.RTCRtpSender?.getCapabilities("video")?.codecs ?? [] }),
        async setParameters({ codecs: _, ...next }: RTCRtpSendParameters) { parameters = next; } },
      receiver: { track: { kind: typeof media === "string" ? media : media.kind } }, mid: null as string | null,
      direction: init.direction as RTCRtpTransceiverDirection,
      currentDirection: init.direction as RTCRtpTransceiverDirection | undefined, setCodecPreferences: vi.fn(),
      stop: vi.fn(() => { transceiver.direction = "stopped"; transceiver.currentDirection = "stopped"; transceiver.sender.track = null; }),
    };
    return transceiver;
  });
  vi.stubGlobal("RTCPeerConnection", class extends EventTarget {
    signalingState = "stable";
    connectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    addTransceiver = add;
    getTransceivers() { return add.mock.results.map(result => result.value); }
    getSenders() { return this.getTransceivers().map(value => value.sender); }
    getReceivers() { return this.getTransceivers().map(value => value.receiver); }
    removeTrack(sender: { track: MediaStreamTrack | null }) { sender.track = null; }
    async setRemoteDescription(description: RTCSessionDescriptionInit) {
      if (description.type === "offer") this.getTransceivers().forEach((transceiver, index) => { transceiver.mid ??= String(index); });
    }
    async createAnswer() { return { type: "answer", sdp: "answer" }; }
    async setLocalDescription(value: RTCSessionDescriptionInit) {
      this.localDescription = value;
      if (value.type === "offer") this.getTransceivers().forEach((transceiver, index) => { transceiver.mid ??= String(index); });
    }
    async createOffer() {
      if (!offers) throw new DOMException("local offer refused", "OperationError");
      return { type: "offer", sdp: "offer" };
    }
    close() {}
  });
  const send = vi.fn(), failed = vi.fn(), outgoingFailed = vi.fn();
  const warning = vi.spyOn(browserDiagnostics, "debugError");
  const transport = new ChannelTransport({ polite: true, iceServers: [], send, receive() {}, connected() {}, roomData() {}, failed, outgoingFailed, ...viewer });
  return { add, send, failed, outgoingFailed, warning, transport };
}

test("an App audio offer leaves unused stream IDs free for a later bundled screen", async () => {
  const { transport, send } = setup();
  const apply = vi.spyOn(transport.pc, "setRemoteDescription");
  const audio = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=inactive\r\na=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n";
  const ids = "a=extmap:10 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id\r\n" +
    "a=extmap:11 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id\r\n";
  const layered = "m=video 9 UDP/TLS/RTP/SAVPF 102\r\n" + ids + "a=rid:q send\r\n";
  const offer = { type: "offer", sdp: audio + ids + layered } as const;
  try {
    transport.signal({ exchangeId: "bootstrap", description: offer });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(apply).toHaveBeenCalledWith({ type: "offer", sdp: audio + layered });
    expect(offer.sdp).toBe(audio + ids + layered);
    const named = { type: "offer", sdp: audio + ids + "a=rid:s recv\r\n" } as const;
    transport.signal({ exchangeId: "named", description: named });
    await vi.waitFor(() => expect(apply).toHaveBeenLastCalledWith(named));
  } finally { transport.close(); }
});

test("ICE diagnostics retain signaling and browser outcomes when terminal stats fail", async () => {
  const { transport, send } = setup(false, {
    polite: false, identity: { sessionId: "session", pairId: "ice-progress-test", peerId: "peer" },
  });
  const pc = transport.pc;
  const setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    Object.defineProperty(pc, "remoteDescription", { value: description });
  });
  let finishEndMarker!: () => void;
  const pendingEndMarker = new Promise<void>(resolve => { finishEndMarker = resolve; });
  const addIceCandidate = vi.fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new DOMException("candidate refused", "OperationError"))
    .mockReturnValueOnce(pendingEndMarker);
  pc.setRemoteDescription = setRemoteDescription;
  pc.addIceCandidate = addIceCandidate;
  pc.getStats = vi.fn(async () => { throw new Error("stats unavailable"); });
  const ordinary = { candidate: "candidate:1 1 udp 1 192.0.2.8 5000 typ host", sdpMid: "0" };
  const emit = (candidate: object | null) => pc.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate }));
  const details = (records: Array<{ event: string; details: { pairId?: string } }>) =>
    records.findLast(record => record.event === "ice-progress" && record.details.pairId === "ice-progress-test")?.details;
  try {
    emit(ordinary);
    emit({ candidate: "candidate:2 1 udp 1 2001:db8::7 5001 typ host" });
    emit({ candidate: "candidate:3 1 udp 1 private-mdns.local 5002 typ host ufrag private-ufrag",
      address: null });
    emit({ candidate: "candidate:4 1 tcp 1 private-hostname.example 9 typ host tcptype active" });
    emit({ candidate: "candidate:unavailable" });
    emit({ candidate: "" });
    emit(null);
    Object.defineProperty(pc, "signalingState", { value: "have-local-offer", configurable: true });
    transport.signal({ exchangeId: "glare", description: { type: "offer", sdp: "v=0\r\n" } });
    transport.signal({ candidate: ordinary });
    await new Promise(resolve => setTimeout(resolve, 0));
    const live = JSON.parse(await browserDiagnostics.exportBrowserDebug());
    expect(details(live.state)).toMatchObject({ lifecycle: "live", progress: {
      local: {
        candidates: 5, endMarkers: 1, gatheringCompletions: 1,
        candidateAddressShapes: { ipv4: 1, ipv6: 1, mdns: 1, other: 1, unavailable: 1 },
      },
      remoteTrickle: { ordinary: { received: 1, ignoredGlare: 1, submitted: 0 } },
    } });

    Object.defineProperty(pc, "signalingState", { value: "stable" });
    transport.signal({ exchangeId: "accepted", description: {
      type: "offer", sdp: `v=0\r\na=${ordinary.candidate}\r\na=end-of-candidates\r\n`,
    } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ exchangeId: "accepted" })));
    transport.signal({ candidate: { ...ordinary, usernameFragment: "unmatched-generation", origin: "linear" } });
    transport.signal({ candidate: ordinary });
    transport.signal({ candidate: ordinary });
    transport.signal({ candidate: { candidate: "" } });
    await vi.waitFor(() => expect(addIceCandidate).toHaveBeenCalledTimes(3));
    transport.close();
    finishEndMarker();

    const exported = await browserDiagnostics.exportBrowserDebug({ includeNetworkAddresses: true });
    const retired = details(JSON.parse(exported).events);
    expect(retired).toMatchObject({ lifecycle: "retired", signalingState: "stable", progress: {
      local: { candidateAddressShapes: { ipv4: 1, ipv6: 1, mdns: 1, other: 1, unavailable: 1 } },
      remoteDescription: {
        received: { descriptions: 2, candidateLines: 1, endMarkers: 1 },
        submitted: { descriptions: 1, candidateLines: 1, endMarkers: 1 },
        resolved: { descriptions: 1, candidateLines: 1, endMarkers: 1 },
      },
      remoteTrickle: {
        ordinary: { received: 3, ignoredGlare: 1, submitted: 2, resolved: 1, rejected: 1 },
        linear: { received: 1, declinedLinear: 1, submitted: 0 },
        end: { received: 1, submitted: 1, resolved: 0, rejected: 0 },
      },
    } });
    for (const privateValue of ["192.0.2.8", "2001:db8::7", "private-mdns.local", "private-hostname.example", "private-ufrag"]) {
      expect(exported).not.toContain(privateValue);
    }
    expect(setRemoteDescription).toHaveBeenCalledOnce();
  } finally { transport.close(); }
});


test("withdrawing one receiver samples its old tracks while the shared pair stays live", async () => {
  const recordReceiver = vi.fn();
  const retire = vi.fn();
  const history = { recordReceiver, retainReceiverStats: vi.fn() };
  const { transport, send } = setup(false, {
    identity: { sessionId: "session", pairId: "shared", peerId: "peer" },
    receiverHistory: () => history,
    retire,
  });
  const oldTrack = Object.assign(track("video"), { id: "old-track" });
  const siblingTrack = Object.assign(track("video"), { id: "sibling-track" });
  const oldStream = new MediaStream([oldTrack]), siblingStream = new MediaStream([siblingTrack]);
  const pc = transport.pc;
  let finishSample!: (report: RTCStatsReport) => void;
  const sample = new Promise<RTCStatsReport>(resolve => { finishSample = resolve; });
  const report = (rows: object[]) => new Map(rows.map((row, index) => [String(index), row])) as RTCStatsReport;
  pc.getStats = vi.fn(async () => report([]));
  const tracks = [{ flowId: "old", streamId: oldStream.id }, { flowId: "sibling", streamId: siblingStream.id }];
  pc.setRemoteDescription = vi.fn(async () => {
    pc.ontrack?.({ streams: [oldStream, siblingStream] } as unknown as RTCTrackEvent);
  });
  const assign = async (exchangeId: string, bindings: ChannelSignal["tracks"]) => {
    transport.signal({ exchangeId, description: { type: "offer", sdp: "offer" }, tracks: bindings });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ exchangeId })));
  };
  try {
    await assign("initial", tracks);
    vi.mocked(pc.getStats).mockReturnValueOnce(sample);
    // Reassign the same stream ID before the terminal sample resolves.
    await assign("replace", [{ ...tracks[0], flowId: "replacement" }, tracks[1]]);
    expect(retire.mock.calls).toEqual([["old"]]);
    expect(transport.hasRemoteStream("sibling", siblingStream)).toBe(true);
    expect(transport.hasRemoteStream("replacement", oldStream)).toBe(true);
    finishSample(report([
      { type: "inbound-rtp", kind: "video", trackIdentifier: oldTrack.id, packetsReceived: 8, bytesReceived: 637, framesDecoded: 0 },
      { type: "inbound-rtp", kind: "video", trackIdentifier: siblingTrack.id, packetsReceived: 17, framesDecoded: 12 },
    ]));
    expect(history.retainReceiverStats).toHaveBeenCalledOnce();
    await history.retainReceiverStats.mock.calls[0][0];
    expect(recordReceiver.mock.calls).toEqual([["shared", "old", {
      stage: "inbound_stats", kind: "video", packetsReceived: 8, bytesReceived: 637, framesDecoded: 0,
    }]]);
  } finally { transport.close(); }
});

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
    oldVideo.mid = "0"; oldAudio.mid = "1"; live.mid = "2";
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

test("retiring an unassociated transceiver defers stop until it receives a mid and allows re-adding a stream", async () => {
  const { add, send, transport } = setup(true);
  const video = track("video"), audio = track("audio");
  const pc = transport.pc as unknown as {
    signalingState: RTCSignalingState;
    setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
    setLocalDescription(description: RTCSessionDescriptionInit): Promise<void>;
  };
  const baseSetLocal = pc.setLocalDescription.bind(pc);
  pc.setLocalDescription = async value => {
    await baseSetLocal(value);
    pc.signalingState = value.type === "offer" ? "have-local-offer" : "stable";
  };
  const baseSetRemote = pc.setRemoteDescription.bind(pc);
  pc.setRemoteDescription = async value => {
    await baseSetRemote(value);
    pc.signalingState = value.type === "offer" ? "have-remote-offer" : "stable";
  };
  try {
    // 1. Offer flow-1 so its transceivers receive mids, keeping the offer in flight.
    transport.setOutgoing(new Map([["flow-1", { kind: "screen", stream: new MediaStream([video, audio]) }]]));
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const firstOffer: ChannelSignal = send.mock.lastCall![0];
    const [f1Video, f1Audio] = add.mock.results.slice(0, 2).map(result => result.value);
    expect(f1Video.mid).not.toBeNull();
    expect(f1Audio.mid).not.toBeNull();

    // 2. While flow-1's offer is in flight: normal stop on flow-1 (mid !== null),
    //    and add + immediately retire flow-2 before any offer gives it a mid (mid === null).
    transport.setOutgoing(new Map([["flow-2", { kind: "screen", stream: new MediaStream([video, audio]) }]]));
    expect(f1Video.stop).toHaveBeenCalledOnce();
    expect(f1Audio.stop).toHaveBeenCalledOnce();
    const [f2Video, f2Audio] = add.mock.results.slice(2, 4).map(result => result.value);
    expect(f2Video.mid).toBeNull();
    expect(f2Audio.mid).toBeNull();

    transport.setOutgoing(new Map());
    expect(f2Video.stop).not.toHaveBeenCalled();
    expect(f2Audio.stop).not.toHaveBeenCalled();
    expect([f2Video.direction, f2Audio.direction]).toEqual(["inactive", "inactive"]);
    expect([f2Video.sender.track, f2Audio.sender.track]).toEqual([null, null]);
    expect(f2Video.setCodecPreferences).toHaveBeenLastCalledWith([]);

    // 3. Answer flow-1's offer; flow-2 is still unassociated so stop remains deferred.
    transport.signal({ exchangeId: firstOffer.exchangeId, description: { type: "answer", sdp: "answer" }, tracks: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(f2Video.stop).not.toHaveBeenCalled();
    expect(f2Audio.stop).not.toHaveBeenCalled();

    // 4. Re-add a fresh stream (flow-3); the next exchange associates flow-2 and cleanly stops it
    //    without touching flow-3's fresh senders.
    const secondOffer: ChannelSignal = send.mock.lastCall![0];
    transport.signal({ exchangeId: secondOffer.exchangeId, description: { type: "answer", sdp: "answer" }, tracks: [] });
    await vi.waitFor(() => {
      expect(f2Video.stop).toHaveBeenCalledOnce();
      expect(f2Audio.stop).toHaveBeenCalledOnce();
    });

    transport.setOutgoing(new Map([["flow-3", { kind: "screen", stream: new MediaStream([video, audio]) }]]));
    const [f3Video, f3Audio] = add.mock.results.slice(4, 6).map(result => result.value);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    const thirdOffer: ChannelSignal = send.mock.lastCall![0];
    expect(thirdOffer.tracks).toHaveLength(1);
    expect(thirdOffer.tracks![0].flowId).toBe("flow-3");
    transport.signal({ exchangeId: thirdOffer.exchangeId, description: { type: "answer", sdp: "answer" }, tracks: [] });
    await vi.waitFor(() => expect(pc.signalingState).toBe("stable"));
    expect(f3Video.stop).not.toHaveBeenCalled();
    expect(f3Audio.stop).not.toHaveBeenCalled();
    expect(f2Video.stop).toHaveBeenCalledOnce();
    expect(f2Audio.stop).toHaveBeenCalledOnce();
  } finally { transport.close(); }
});

test("manual H264 with no local FMTP uses the existing single-family offer", async () => {
  const { add, outgoingFailed, transport } = setup();
  const h264 = { mimeType: "video/H264", clockRate: 90000 };
  const vp8 = { mimeType: "video/VP8", clockRate: 90000 };
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [vp8, h264] }) });
  try {
    transport.setOutgoing(new Map([["screen", {
      kind: "screen", stream: new MediaStream([track("video")]), codec: manualVideoCodecPreference("h264"),
    }]]));
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.results[0].value.setCodecPreferences).toHaveBeenCalledWith([h264]);
    expect(outgoingFailed).not.toHaveBeenCalled();
    expect(await transport.configureVideoCodec("screen", "vp8")).toEqual(["refused"]);
  } finally { transport.close(); }
});

test.each([["current", "exchange", "missing-receiver"], ["obsolete", "prior", undefined]] as const)(
  "better picture diagnostics handle a %s offer", async (label, pictureExchange, reason) => {
    const caseExchange = label === "current" ? "exchange" : "obsolete-exchange";
    const { send, transport } = setup();
    try {
      transport.signal({
        exchangeId: caseExchange,
        description: { type: "offer", sdp: "private-fixture-sdp" },
        tracks: [{ flowId: "flow", streamId: "floor" }],
        picture: { flowId: "flow", streamId: "trial", exchangeId: pictureExchange, state: "offered" },
      });
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ exchangeId: caseExchange }),
      ));
      const report = await browserDiagnostics.exportBrowserDebug();
      const events = JSON.parse(report).events;
      const declined = events.filter((event: { event: string; details?: { exchangeId: string } }) => event.event === "picture-answer-declined" && event.details?.exchangeId === caseExchange).at(-1);
      if (reason) expect(declined?.details).toMatchObject({ exchangeId: caseExchange, flowId: "flow", streamId: "trial", reason });
      if (!reason) expect(declined).toBeUndefined();
      expect(report).not.toContain("private-fixture-sdp");
    } finally { transport.close(); }
  },
);
const av1 = { mimeType: "video/AV1", clockRate: 90000 }, vp8 = { mimeType: "video/VP8", clockRate: 90000 };
const h264 = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "packetization-mode=1" };
const h265 = { mimeType: "video/H265", clockRate: 90000, sdpFmtpLine: "level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST" };
// A receiver stops taking a sender, and takes it again, by the direction of that section in its own offers. A local
// offer that fails refuses what it carried new: a sender confirmed before it was muted is not new.
test.each([
  ["confirmed before its receiver muted it is kept", true],
  ["first answered inactive is refused", false],
])("through a failed local offer a sender %s", async (_, confirmedFirst) => {
  const { add, send, outgoingFailed, warning, transport, publish, offer, answer } = sharedScreen();
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  try {
    publish(null);
    const [picture] = add.mock.results.map(result => result.value);
    if (!confirmedFirst) picture.currentDirection = "inactive";
    answer(await offer());
    if (confirmedFirst) {
      // The answer is applied, and confirms the picture, before its receiver mutes it.
      expect(await transport.configureVideoCodec("screen", "h264", ["av1"])).toEqual(["applied"]);
      picture.currentDirection = "inactive";
      transport.signal({ exchangeId: "muted", description: { type: "offer", sdp: "offer" }, tracks: [] });
      await vi.waitFor(() => expect(send.mock.lastCall![0]).toMatchObject({ exchangeId: "muted", description: { type: "answer" } }));
    }
    pc.createOffer = async () => { throw new DOMException("local offer refused", "OperationError"); };
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("webrtc", "local-offer-failed", expect.any(DOMException),
      expect.objectContaining({ flows: confirmedFirst ? [] : ["screen"] })));
    expect(outgoingFailed.mock.calls).toEqual(confirmedFirst ? [] : [["screen"]]);
    expect(picture.stop).toHaveBeenCalledTimes(confirmedFirst ? 0 : 1);
  } finally { transport.close(); }
});

/** What a sender reads back is every format the page knows, so this is also what an answer negotiated. */
const knows = (...codecs: RTCRtpCodec[]) => vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs }) });

test("attaches a fixed VP8 relay after codec preflight refuses H264 preferences", async () => {
  const { add, outgoingFailed, transport } = setup();
  const sendOnly = { ...h264, sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e029" };
  const repair = { mimeType: "video/rtx", clockRate: 90000 };
  knows(sendOnly, vp8, repair);
  const create = add.getMockImplementation()!;
  add.mockImplementation((...args) => {
    const transceiver = create(...args);
    transceiver.setCodecPreferences.mockImplementation((codecs: RTCRtpCodec[]) => {
      if (codecs.includes(sendOnly)) throw new DOMException("Invalid codec preferences: invalid codec with name H264", "InvalidModificationError");
    });
    return transceiver;
  });
  try {
    const video = track("video");
    const codec = await preferredVideoCodecForTrack(video, new AbortController().signal);
    expect(add.mock.results[0].value.setCodecPreferences).toHaveBeenCalledExactlyOnceWith([sendOnly, repair]);
    expect(codec).toBe("vp8");
    transport.setOutgoing(new Map([["relayed-screen", {
      kind: "screen", stream: new MediaStream([video]),
      codec: automaticVideoCodecPreference(codec), fixedVideoCodec: true,
    }]]));
    const sender = add.mock.results[1].value;
    expect(sender.setCodecPreferences).toHaveBeenCalledExactlyOnceWith([vp8, repair]);
    expect(sender.sender.track).not.toBeNull();
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

/** A screen with its sound, shared under a chosen advanced format by default, and what drives its pair. A receiver that takes layers is Native. */
function sharedScreen(
  codecs: RTCRtpCodec[] = [vp8, h264, av1],
  videoPool?: BrowserEncodingPool,
  canReceiveVideoLayers = false,
  defaultCodec: BrowserVideoCodecPreference = automaticVideoCodecPreference("h264", "av1"),
) {
  const context = setup(true, { videoPool, canReceiveVideoLayers }), { send, transport } = context;
  knows(...codecs);
  const source = new MediaStream([track("video"), track("audio")]);
  source.getVideoTracks()[0].getSettings = () => ({ width: 1280, height: 720, frameRate: 48 });
  /** null: the viewer is not on the flow, or its sharer chose Auto or a fixed floor format. */
  const profile = (maxFramerate = 30) => ({ resolution: { width: 1920, height: 1080 }, maxFramerate, maxBitrate: 4_000_000, degradationPreference: "maintain-resolution" as const });
  const publish = (better: "offer" | "hold" | null = "offer", codec = defaultCodec, maxFramerate = 30) => transport.setOutgoing(new Map([["screen", {
    kind: "screen" as const, stream: source, codec, better: better ?? undefined, profile: profile(maxFramerate),
  }]]));
  /** The offer a Browser asks for once a sender is added or stopped. */
  const offer = async (): Promise<ChannelSignal> => {
    const sent = send.mock.calls.length;
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    return send.mock.lastCall![0];
  };
  const answer = (to: ChannelSignal, picture?: PictureSignal) =>
    transport.signal({ exchangeId: to.exchangeId, description: { type: "answer", sdp: "answer" }, ...(picture && { picture }) });
  return { ...context, source, profile, publish, offer, answer };
}

/** A screen its viewer has proved, up to the offer that carries a better picture beside it. */
async function offeredPicture(codecs?: RTCRtpCodec[], codec?: BrowserVideoCodecPreference) {
  const context = sharedScreen(codecs, undefined, false, codec), { add, publish, offer, answer } = context;
  publish("offer", codec);
  answer(await offer());
  await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
  const offered = await offer();
  return { ...context, offered, picture: offered.picture!, candidate: add.mock.results[2].value,
    flow: { flowId: "screen", streamId: add.mock.calls[0][1].streams![0].id }, better: { flowId: "screen", streamId: add.mock.calls[2][1].streams![0].id } };
}

test.each([
  ["direct viewer", false],
  ["linked Native receiver", true],
] as const)("Auto keeps the compatible floor on %s without shadow AV1 or HEVC trials or supplies", async (_, canReceiveVideoLayers) => {
  const { add, transport, publish, offer, answer } = sharedScreen(
    [vp8, h264, h265, av1], undefined, canReceiveVideoLayers, automaticVideoCodecPreference("h264"),
  );
  try {
    publish("offer", automaticVideoCodecPreference("h264"));
    const initial = await offer();
    expect(initial.picture).toBeUndefined();
    expect(initial.tracks).toHaveLength(1);
    answer(initial);
    expect(await transport.configureVideoCodec("screen", "h264", [])).toEqual(["applied"]);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[0][1].sendEncodings).toEqual(
      canReceiveVideoLayers
        ? [expect.objectContaining({ codec: h264, rid: "q" }), expect.objectContaining({ codec: h264, rid: "h" })]
        : [expect.objectContaining({ codec: h264 })],
    );
  } finally { transport.close(); }
});

test("a better picture that falls due while this side makes an offer goes whole with the next one", async () => {
  const { add, send, transport, publish, offer, answer } = sharedScreen();
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  try {
    publish("hold");
    answer(await offer());
    const immediate = pc.createOffer;
    let finish = () => {};
    pc.createOffer = vi.fn(() => new Promise<RTCSessionDescriptionInit>(resolve => { finish = () => resolve({ type: "offer", sdp: "offer" }); }));
    const sent = send.mock.calls.length;
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(pc.createOffer).toHaveBeenCalled());
    publish();
    pc.createOffer = immediate;
    finish();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    const first: ChannelSignal = send.mock.lastCall![0];
    expect(first.picture).toBeUndefined();

    answer(first);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    const offered = await offer();
    answer(offered, { ...offered.picture!, state: "accepted" });
    await vi.waitFor(() => expect(add.mock.results[2].value.sender.track).not.toBeNull());
  } finally { transport.close(); }
});

test("a viewer that shows a screen is offered AV1 beside it, and the screen moves to it once the viewer shows that", async () => {
  const { add, send, transport, publish, answer, offered, picture, candidate, flow, better } = await offeredPicture();
  try {
    expect(add.mock.calls[2]).toEqual(["video", expect.objectContaining({ direction: "sendonly", sendEncodings: [expect.objectContaining({ codec: av1 })] })]);
    expect(candidate.setCodecPreferences).toHaveBeenCalledWith([av1, h264, vp8]);
    expect(offered).toMatchObject({ picture: { ...better, exchangeId: offered.exchangeId, state: "offered" }, tracks: [flow] });
    expect(candidate.sender.track).toBeNull();

    // On trial it is held to the screen's low layer ceiling, a quarter of the flow's, and settings its flow is given meanwhile keep it there.
    const ceiling = () => candidate.sender.getParameters().encodings[0].maxBitrate;
    expect(add.mock.calls[2][1].sendEncodings![0].maxBitrate).toBe(1_000_000);
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    publish("offer", undefined, 15);
    await vi.waitFor(() => expect(candidate.sender.getParameters().encodings[0].maxFramerate).toBe(15));
    expect(ceiling()).toBe(1_000_000);
    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    // The picture it now is takes the flow's ceiling.
    expect(ceiling()).toBe(4_000_000);

    // Sound stays where it was, so the screen now names both streams, and the first picture's sender is released.
    const moved: ChannelSignal = send.mock.lastCall![0];
    expect(moved.picture).toBeUndefined();
    expect(moved.tracks).toHaveLength(2);
    expect(moved.tracks).toEqual(expect.arrayContaining([flow, better]));
    expect(add.mock.results[0].value.stop).toHaveBeenCalledOnce();
    expect(candidate.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a screen moved to manual AV1 returns to the floor on Auto and proves AV1 again if reselected", async () => {
  const { add, send, transport, publish, offer, answer, offered, picture, candidate } = await offeredPicture();
  const chosen = () => candidate.sender.getParameters().encodings[0].codec;
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    answer(send.mock.lastCall![0]);

    // Keeping manual AV1 leaves the picture its viewer proved where it is.
    expect(await transport.configureVideoCodec("screen", "h264", ["av1"])).toEqual(["applied"]);
    expect(chosen()).toEqual(av1);

    // Switching live to Auto returns to the negotiated floor and offers no trial.
    publish(null, automaticVideoCodecPreference("h264"));
    expect(await transport.configureVideoCodec("screen", "h264", [])).toEqual(["applied"]);
    expect(chosen()).toEqual(h264);
    expect(add).toHaveBeenCalledTimes(3);

    // Reselecting manual AV1 does not change this sender back in place: the viewer proves AV1 again.
    publish("offer", automaticVideoCodecPreference("h264", "av1"));
    expect(await transport.configureVideoCodec("screen", "h264", ["av1"])).toEqual(["applied"]);
    expect(chosen()).toEqual(h264);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    const again = await offer();
    expect(again.picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });

    // A choice made during that trial reaches the flow's sender and leaves the candidate alone.
    expect(await transport.configureVideoCodec("screen", "h264", ["av1"])).toEqual(["applied"]);
  } finally { transport.close(); }
});

test("a live manual-to-Auto transition withdraws a pending trial and returns a proved sender to its negotiated floor or handles refusal", async () => {
  // Pending trial is withdrawn cleanly when switching manual AV1 -> Auto.
  {
    const { add, transport, publish, offer, answer, offered, picture, candidate, flow } = await offeredPicture([vp8, h264, h265, av1]);
    try {
      answer(offered, { ...picture, state: "accepted" });
      await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
      publish(null, automaticVideoCodecPreference("h264"));
      expect(candidate.stop).toHaveBeenCalledOnce();
      expect(await transport.configureVideoCodec("screen", "h264", [])).toEqual(["applied"]);
      const withdrawn = await offer();
      expect(withdrawn.tracks).toEqual([flow]);
      expect(withdrawn.picture).toBeUndefined();
      expect(add.mock.results[0].value.stop).not.toHaveBeenCalled();
    } finally { transport.close(); }
  }

  // Proved AV1 sender whose section negotiated only VP8 as floor returns to VP8 on Auto,
  // while strict manual H264 still reports not-negotiated without falling back to VP8.
  {
    const { send, transport, publish, answer, offered, picture, candidate } = await offeredPicture([vp8, h264, av1]);
    try {
      answer(offered, { ...picture, state: "accepted" });
      await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
      const sent = send.mock.calls.length;
      transport.signal({ picture: { ...picture, state: "presented" } });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
      answer(send.mock.lastCall![0]);
      knows(vp8, av1);
      publish(null, manualVideoCodecPreference("h264"));
      expect(await transport.configureVideoCodec("screen", "h264", [])).toEqual(["not-negotiated"]);
      expect(candidate.sender.getParameters().encodings[0].codec).toEqual(av1);
      publish(null, automaticVideoCodecPreference("h264"));
      expect(await transport.configureVideoCodec("screen", "h264", [])).toEqual(["applied"]);
      expect(candidate.sender.getParameters().encodings[0].codec).toEqual(vp8);
      expect(candidate.stop).not.toHaveBeenCalled();
    } finally { transport.close(); }
  }

  // A refused live manual->Auto edit keeps the working AV1 encoding without failing the flow.
  {
    const { outgoingFailed, send, transport, publish, answer, offered, picture, candidate } = await offeredPicture([vp8, h264, av1]);
    try {
      answer(offered, { ...picture, state: "accepted" });
      await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
      const sent = send.mock.calls.length;
      transport.signal({ picture: { ...picture, state: "presented" } });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
      answer(send.mock.lastCall![0]);
      candidate.sender.setParameters = async () => { throw new DOMException("refused", "InvalidModificationError"); };
      publish(null, automaticVideoCodecPreference("h264"));
      expect(await transport.configureVideoCodec("screen", "h264", [])).toEqual(["refused"]);
      expect(candidate.sender.getParameters().encodings[0].codec).toEqual(av1);
      expect(candidate.stop).not.toHaveBeenCalled();
      expect(outgoingFailed).not.toHaveBeenCalled();
    } finally { transport.close(); }
  }
});

test("switching manual AV1 to manual HEVC withdraws an in-flight AV1 trial and offers HEVC", async () => {
  const { add, transport, publish, offer, answer, offered, picture, candidate } = await offeredPicture([vp8, h264, h265, av1]);
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    publish("offer", automaticVideoCodecPreference("h264", "h265"));
    expect(candidate.stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    expect(add.mock.calls[3][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265 })]);
    expect((await offer()).picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });
  } finally { transport.close(); }
});

test("a sharer's chosen better format is the only one offered, though the sender makes H265 too", async () => {
  const { add, transport, candidate } = await offeredPicture([vp8, h264, av1, h265], automaticVideoCodecPreference("h264", "av1"));
  try {
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: av1 })]);
    expect(candidate.setCodecPreferences).toHaveBeenCalledWith([av1, h264, vp8]);
  } finally { transport.close(); }
});

test("manual HEVC unnegotiated by a viewer keeps the working H264 floor without trying AV1", async () => {
  const { add, transport, offer, answer, offered, picture, candidate } = await offeredPicture([vp8, h264, av1, h265], automaticVideoCodecPreference("h264", "h265"));
  try {
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265 })]);
    expect(candidate.setCodecPreferences).toHaveBeenCalledWith([h265, h264, vp8]);

    // The viewer took the candidate's media section and negotiated no H265 in it.
    knows(vp8, h264, av1);
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.stop).toHaveBeenCalledOnce());
    const withdrawn = await offer();
    expect(withdrawn.picture).toBeUndefined();
    answer(withdrawn);
    expect(add).toHaveBeenCalledTimes(3);
    expect(add.mock.results[0].value.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a candidate is held to a quarter of what its floor is granted where the pair carries less than the flow's settings", async () => {
  const { add, transport, publish, offer, answer } = sharedScreen();
  try {
    publish();
    // The pair grants the floor 1.2 Mbps of the flow's 4 Mbps.
    Object.assign(add.mock.results[0].value.sender, { getStats: async () => new Map([["floor",
      { id: "floor", type: "outbound-rtp", kind: "video", targetBitrate: 1_200_000 }]]) });
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    const candidate = add.mock.results[2].value, offered = await offer();
    expect(add.mock.calls[2][1].sendEncodings![0].maxBitrate).toBe(300_000);

    // The trial keeps that ceiling when its flow is given other settings meanwhile.
    answer(offered, { ...offered.picture!, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    publish("offer", undefined, 15);
    await vi.waitFor(() => expect(candidate.sender.getParameters().encodings[0].maxFramerate).toBe(15));
    expect(candidate.sender.getParameters().encodings[0].maxBitrate).toBe(300_000);
  } finally { transport.close(); }
});

// The pool budgets a member from the profile it is given, so a candidate on trial tells it the trial's ceiling
// and a producer is chosen for no more than that.
test("a candidate outside the encoding pool sends through the ordinary video sender", async () => {
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  const createElement = vi.fn(() => ({ getContext: () => ({}), captureStream: () => ({ getVideoTracks: () => [track("video")] }) }));
  vi.stubGlobal("document", { createElement });
  const create = vi.fn(() => null);
  const { add, transport, publish, offer, answer } = sharedScreen([h264, vp8, h265, av1], { create, dispose() {} } as unknown as BrowserEncodingPool, false, automaticVideoCodecPreference("h264", "h265"));
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    const candidate = add.mock.results[2].value.sender;
    const offered = await offer();
    answer(offered, { ...offered.picture!, state: "accepted" });
    await vi.waitFor(() => expect(candidate.track?.kind).toBe("video"));
    expect(candidate.getParameters().encodings[0].codec).toMatchObject({ mimeType: "video/H265" });
    expect(createElement).toHaveBeenCalledTimes(1);
    expect(create.mock.calls).toHaveLength(1);
  } finally { transport.close(); }
});

test("a pool that may encode for a candidate is given the trial's ceiling, and the flow's once the viewer shows it", async () => {
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({}), captureStream: () => ({ getVideoTracks: () => [track("video")] }) }) });
  const asked = new Map<RTCRtpSender, number[]>();
  const create = vi.fn((_source: MediaStreamTrack, sender: RTCRtpSender, _pc: RTCPeerConnection, profile: VideoSenderProfile) => {
    asked.set(sender, [profile.maxBitrate]);
    return { changeCodec: apply => apply(), updateProfile: async next => { asked.get(sender)!.push(next.maxBitrate); }, carrierScale: () => undefined,
      setPaused() {}, metrics: value => value, limited: () => undefined, dispose() {} } satisfies BrowserPooledSender;
  });
  const { add, send, transport, publish, offer, answer } = sharedScreen(undefined, { create, dispose() {} } as unknown as BrowserEncodingPool);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    const floor = add.mock.results[0].value.sender, candidate = add.mock.results[2].value.sender, offered = await offer();
    answer(offered, { ...offered.picture!, state: "accepted" });
    await vi.waitFor(() => expect(asked.get(candidate)).toBeDefined());
    publish("offer", undefined, 15);
    await vi.waitFor(() => expect(asked.get(candidate)!.length).toBeGreaterThan(1));
    expect(new Set(asked.get(candidate))).toEqual(new Set([1_000_000]));
    expect(new Set(asked.get(floor))).toEqual(new Set([4_000_000]));

    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...offered.picture!, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    expect(asked.get(candidate)!.at(-1)).toBe(4_000_000);
  } finally { transport.close(); }
});

// An explicit edit waits for the pool to take it outside the sender queue, and the viewer's word on a candidate can
// arrive meanwhile. The members here answer as the pool's do: one that retires, or is given a newer profile, rejects
// the change it was still making.
test("an explicit edit of a screen's settings withdraws the better picture on trial, and one is offered at the settings it leaves", async () => {
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({}), captureStream: () => ({ getVideoTracks: () => [track("video")] }) }) });
  const members = new Map<RTCRtpSender, { asked: number[]; accept(): void }>();
  const create = vi.fn((_source: MediaStreamTrack, sender: RTCRtpSender, _pc: RTCPeerConnection, profile: VideoSenderProfile) => {
    let current = profile, retired = false, change: { promise: Promise<void>; resolve(): void; reject(error: Error): void } | undefined;
    const finish = (error?: Error) => { const done = change; change = undefined; if (error) done?.reject(error); else done?.resolve(); };
    const asked = [profile.maxBitrate];
    members.set(sender, { asked, accept: () => finish() });
    return { changeCodec: apply => apply(), carrierScale: () => undefined, setPaused() {}, metrics: value => value, limited: () => undefined,
      updateProfile(next) {
        if (retired) return Promise.reject(new DOMException("retired", "AbortError"));
        if (videoQualitySettingsEqual(current, next)) return change?.promise ?? Promise.resolve();
        finish(new DOMException("replaced", "AbortError"));
        current = next;
        asked.push(next.maxBitrate);
        let resolve!: () => void, reject!: (error: Error) => void;
        const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
        change = { promise, resolve, reject };
        return promise;
      },
      dispose() { retired = true; finish(new DOMException("retired", "AbortError")); },
    } satisfies BrowserPooledSender;
  });
  const { add, transport, profile, publish, offer, answer } = sharedScreen(undefined, { create, dispose() {} } as unknown as BrowserEncodingPool);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    const floor = add.mock.results[0].value, candidate = add.mock.results[2].value, offered = await offer();
    answer(offered, { ...offered.picture!, state: "accepted" });
    await vi.waitFor(() => expect(members.has(candidate.sender)).toBe(true));

    const edit = transport.configureVideo("screen", { ...profile(), maxBitrate: 800_000 });
    await vi.waitFor(() => expect(members.get(floor.sender)!.asked).toContain(800_000));
    // The viewer shows the candidate while the pool is still taking the edit: its word is read a queue turn before the pool answers.
    transport.signal({ picture: { ...offered.picture!, state: "presented" } });
    await transport.configureAudio("screen", 96_000);
    for (const member of members.values()) member.accept();
    await edit;

    // The edit reached the screen's own sender, which stays, and no trial began beside the edit.
    expect(floor.stop).not.toHaveBeenCalled();
    expect(candidate.stop).toHaveBeenCalledOnce();
    expect(members.get(floor.sender)!.asked).toEqual([4_000_000, 800_000]);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    expect(add.mock.calls[3][1].sendEncodings![0].maxBitrate).toBe(200_000);
  } finally { transport.close(); }
});

test("editing another screen keeps the active picture trial and its source audio", async () => {
  const { add, transport, answer, offered, picture, candidate, source, profile } = await offeredPicture([h264, vp8, h265, av1], automaticVideoCodecPreference("h264", "h265"));
  const second = new MediaStream([track("video")]);
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const audio = add.mock.results[1].value.sender.track;
    transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: source, codec: automaticVideoCodecPreference("h264", "h265"), better: "offer", profile: profile() }],
      ["other", { kind: "screen", stream: second, codec: automaticVideoCodecPreference("h264", "h265"), better: "hold", profile: profile() }],
    ]));
    await transport.configureVideo("other", { ...profile(), maxBitrate: 1_800_000, maxFramerate: 24 });
    expect(candidate.stop).not.toHaveBeenCalled();
    expect(add.mock.results[1].value.sender.track).toBe(audio);
    expect(add.mock.results[3].value.sender.getParameters().encodings[0]).toMatchObject({ maxBitrate: 1_800_000, maxFramerate: 24 });
    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(add.mock.results[0].value.stop).toHaveBeenCalledOnce());
    expect(candidate.stop).not.toHaveBeenCalled();
    expect(add.mock.results[1].value.sender.track).toBe(audio);
  } finally { transport.close(); }
});

// The candidate is withdrawn and the screen stays as it was. A source the viewer judged, or that ran out its wait,
// is not offered again while the viewer goes on with the flow at the same settings; one the sharer's side withdrew is.
test.each([
  ["an answer that does not accept it", "hold", false],
  ["an answer that refuses its media section", "hold", false],
  ["the viewer's failure", "hold", false],
  ["the viewer's failure, after which the viewer leaves the flow and takes it up again", null, true],
  ["the viewer's failure, after which the picture's settings change", "settings", true],
  ["the viewer's failure, after which its sharer edits the picture's settings", "edit", true],
  ["the end of its wait", "hold", false],
  ["another route the pair compares", "hold", true],
] as const)("a better picture ends with %s", async (ending, meanwhile, again) => {
  vi.useFakeTimers();
  const { add, transport, profile, publish, offer, answer, offered, picture, candidate, flow } = await offeredPicture();
  try {
    if (ending === "an answer that does not accept it") answer(offered);
    else if (ending === "an answer that refuses its media section") {
      candidate.currentDirection = "stopped";
      answer(offered);
    } else {
      answer(offered, { ...picture, state: "accepted" });
      await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
      if (ending.startsWith("the viewer's failure")) transport.signal({ picture: { ...picture, state: "failed" } });
      else if (ending === "the end of its wait") vi.advanceTimersByTime(SCREEN_PREPARE_MS);
      else publish("hold");
    }
    await vi.waitFor(() => expect(candidate.stop).toHaveBeenCalledOnce());
    const withdrawn = await offer();
    expect(withdrawn).toMatchObject({ tracks: [flow] });
    expect(withdrawn.picture).toBeUndefined();

    answer(withdrawn);
    // What happens to the flow before the viewer has proved it again. The sharer's edit reaches the flow's
    // senders first, and its pair then publishes the same settings.
    if (meanwhile === "edit") await transport.configureVideo("screen", profile(15));
    const changed = meanwhile === "settings" || meanwhile === "edit";
    if (changed) publish("hold", undefined, 15);
    else publish(meanwhile);
    publish(undefined, undefined, changed ? 15 : 30);
    if (again) await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    expect((await offer()).picture?.state).toBe(again ? "offered" : undefined);
  } finally { transport.close(); }
});

test("a better picture whose sender cannot take the picture is withdrawn, and the copy made for it is released", async () => {
  const { transport, source, answer, offered, picture, candidate } = await offeredPicture();
  const copy = vi.spyOn(source.getVideoTracks()[0], "clone");
  candidate.sender.replaceTrack = async () => { throw new DOMException("refused", "InvalidModificationError"); };
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.stop).toHaveBeenCalledOnce());
    expect(copy).toHaveBeenCalledOnce();
    expect(copy.mock.results[0].value.stop).toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a confirmed trial tells the viewer it ended after an unrelated local offer fails", async () => {
  const { answer, offered, picture, candidate, flow, transport, send, warning } = await offeredPicture();
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    const failure = new DOMException("local offer refused", "OperationError");
    pc.createOffer = vi.fn(pc.createOffer).mockRejectedValueOnce(failure);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("webrtc", "local-offer-failed", failure,
      expect.objectContaining({ flows: [] })));
    transport.signal({ picture: { ...picture, state: "failed" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    expect(candidate.stop).toHaveBeenCalledOnce();
    expect(send.mock.lastCall![0].tracks).toEqual([flow]);
    expect(send.mock.lastCall![0].picture).toBeUndefined();
  } finally { transport.close(); }
});

test("a better picture this side cannot offer is withdrawn and not tried again, and the screen stays as it was", async () => {
  const { add, outgoingFailed, transport, publish, offer, answer } = sharedScreen();
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    pc.createOffer = async () => { throw new DOMException("local offer refused", "OperationError"); };
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(add.mock.results[2].value.direction).toBe("inactive"));
    expect(add.mock.results[2].value.stop).not.toHaveBeenCalled();
    expect(add.mock.results[2].value.setCodecPreferences).toHaveBeenLastCalledWith([]);
    publish();
    expect(await transport.configureVideoCodec("screen", "h264", ["av1"])).toEqual(["applied"]);
    expect(add).toHaveBeenCalledTimes(3);
    expect(add.mock.results[0].value.stop).not.toHaveBeenCalled();
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

// After a local offer that failed, the connection's own request for one is not heard: the candidate's maker asks.
test("a better picture that falls due after a failed local offer is offered without the connection asking", async () => {
  const { add, send, transport, publish, offer, answer } = sharedScreen();
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    const make = pc.createOffer;
    pc.createOffer = async () => { throw new DOMException("local offer refused", "OperationError"); };
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(add.mock.results[2].value.direction).toBe("inactive"));
    expect(add.mock.results[2].value.stop).not.toHaveBeenCalled();
    pc.createOffer = make;
    const sent = send.mock.calls.length;
    // Other settings are judged anew.
    publish("offer", undefined, 60);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    expect(send.mock.lastCall![0].picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });
    answer(send.mock.lastCall![0]);
    await vi.waitFor(() => expect(add.mock.results[2].value.stop).toHaveBeenCalledOnce());
  } finally { transport.close(); }
});

test("a polite answer names only associated streams and offers the rolled-back and late senders next", async () => {
  const { add, send, transport } = setup(true);
  const pc = transport.pc as unknown as { signalingState: string; setRemoteDescription(): Promise<void> };
  const voice = { kind: "voice", stream: new MediaStream([track("audio")]) } as const;
  const screen = { kind: "screen", stream: new MediaStream([track("video")]) } as const;
  try {
    transport.setOutgoing(new Map([["voice", voice]]));
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    pc.signalingState = "have-local-offer";
    transport.setOutgoing(new Map<string, typeof voice | typeof screen>([["voice", voice], ["screen", screen]]));
    pc.setRemoteDescription = async () => {
      // The remote offer has no section for either local sender.
      for (const { value } of add.mock.results) Object.assign(value, { mid: null, currentDirection: null });
      pc.signalingState = "stable";
    };
    transport.signal({ exchangeId: "crossing", description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls[1][0]).toMatchObject({ exchangeId: "crossing", description: { type: "answer" }, tracks: [] });
    expect(send.mock.calls[2][0]).toMatchObject({ description: { type: "offer" }, tracks: [{ flowId: "voice" }, { flowId: "screen" }] });
  } finally { transport.close(); }
});

test("a polite answer keeps the screen's stream and reoffers its rolled-back audio sender", async () => {
  const { add, send, transport } = setup(true);
  const pc = transport.pc as unknown as { signalingState: string; setRemoteDescription(): Promise<void> };
  const stream = new MediaStream([track("video")]);
  const outgoing = new Map([["screen", { kind: "screen", stream } as const]]);
  try {
    transport.setOutgoing(outgoing);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const tracks = send.mock.calls[0][0].tracks;
    expect(tracks).toEqual([{ flowId: "screen", streamId: expect.any(String) }]);
    transport.signal({ exchangeId: send.mock.calls[0][0].exchangeId, description: { type: "answer", sdp: "video" }, tracks: [] });
    await new Promise(resolve => setTimeout(resolve, 0));

    stream.addTrack(track("audio"));
    transport.setOutgoing(outgoing);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const audio = add.mock.results[1].value;
    expect(audio.mid).not.toBeNull();
    pc.signalingState = "have-local-offer";
    pc.setRemoteDescription = async () => {
      Object.assign(audio, { mid: null, currentDirection: null });
      pc.signalingState = "stable";
    };
    transport.signal({ exchangeId: "crossing", description: { type: "offer", sdp: "video" }, tracks: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4));
    expect(send.mock.calls[2][0]).toMatchObject({ description: { type: "answer" }, tracks });
    expect(send.mock.calls[3][0]).toMatchObject({ description: { type: "offer" }, tracks });
    expect(audio.mid).not.toBeNull();
  } finally { transport.close(); }
});

test("a better picture whose offer this side gives way on is withdrawn and offered anew", async () => {
  const { add, transport, offer, candidate } = await offeredPicture();
  const pc = transport.pc as unknown as { signalingState: string; setRemoteDescription(): Promise<void> };
  try {
    // The viewer's own offer crosses the one that carries the candidate.
    pc.signalingState = "have-local-offer";
    pc.setRemoteDescription = async () => { pc.signalingState = "stable"; };
    transport.signal({ exchangeId: "crossing", description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(candidate.stop).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    expect((await offer()).picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });
  } finally { transport.close(); }
});

// The sender's answer to the viewer's own exchange says nothing of a picture still on trial. It ends one only by
// naming the picture's stream as the flow's, which is how a move reaches a viewer whose offer came first.
test.each([
  ["the sender's next offer withdraws it", false],
  ["the sender's answer names it the flow's", true],
] as const)("a viewer keeps the better picture it prepared across an exchange of its own, until %s", async (_, moved) => {
  const pictureRemoved = vi.fn();
  const { add, send, transport } = setup(true, { picture: () => true, pictureRemoved });
  const stream = new MediaStream([track("video")]), flow = { flowId: "screen", streamId: "first" };
  const incoming = { mid: "9", currentDirection: "recvonly", sender: { track: null },
    receiver: { track: stream.getVideoTracks()[0], getParameters: () => ({ codecs: [{ mimeType: "video/AV1", payloadType: 45 }] }) } };
  const pc = transport.pc as unknown as { getTransceivers(): unknown[]; setRemoteDescription(): Promise<void> };
  pc.getTransceivers = () => [...add.mock.results.map(result => result.value), incoming];
  pc.setRemoteDescription = async () => { transport.pc.ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent); };
  const offered: PictureSignal = { flowId: "screen", streamId: stream.id, exchangeId: "offered", state: "offered" };
  /** Whatever was signalled before has been handled once this side's next message is out. */
  const settled = async () => {
    const sent = send.mock.calls.length;
    transport.resync();
    await vi.waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(sent));
  };
  /** An exchange the viewer begins, answered with what the sender's flow names. */
  const own = async (tracks: NonNullable<ChannelSignal["tracks"]>) => {
    const sent = send.mock.calls.length;
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    transport.signal({ exchangeId: send.mock.lastCall![0].exchangeId, description: { type: "answer", sdp: "answer" }, tracks });
    await settled();
  };
  try {
    transport.signal({ exchangeId: "offered", description: { type: "offer", sdp: "offer" }, tracks: [flow], picture: offered });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ picture: { ...offered, state: "accepted" } })));

    transport.setOutgoing(new Map([["voice", { kind: "voice", stream: new MediaStream([track("audio")]) }]]));
    await own([flow]);
    expect(pictureRemoved).not.toHaveBeenCalled();

    if (moved) await own([flow, { flowId: "screen", streamId: stream.id }]);
    else {
      transport.signal({ exchangeId: "withdrawn", description: { type: "offer", sdp: "offer" }, tracks: [flow] });
      await settled();
    }
    expect(pictureRemoved.mock.calls).toEqual([[offered, moved ? stream : undefined]]);
  } finally { transport.close(); }
});

test.each([false, true])("a capture returning below its ceiling retires the old scale (layers: %s)", async layered => {
  const { add, transport } = setup(true, { canReceiveVideoLayers: layered });
  let size = { width: 2560, height: 1440 };
  const source = track("video");
  source.getSettings = () => size;
  source.clone = () => Object.assign(track("video"), { getSettings: source.getSettings });
  const profile = { resolution: { width: 1920, height: 1080 }, maxFramerate: 30, maxBitrate: 5_000_000 };
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([source]), profile }]]));
    const sender = add.mock.results[0].value.sender;
    Object.assign(sender, { getStats: async () => new Map() });
    await transport.configureVideo("screen", profile);
    const scales = () => sender.getParameters().encodings.map((e: RTCRtpEncodingParameters) => e.scaleResolutionDownBy);
    expect(scales()).toEqual(layered ? [8 / 3, 4 / 3] : [4 / 3]);
    const write = vi.spyOn(sender, "setParameters");
    // The half-size layer keeps its full budget at either size.
    size = profile.resolution;
    await transport.screenLimited("screen");
    await vi.waitFor(() => expect(scales()).toEqual(layered ? [2, 1] : [1]));
    await transport.screenLimited("screen");
    expect(write).toHaveBeenCalledOnce();
    size = { width: 2560, height: 1440 };
    expect(transport.refreshScreenSize("screen")).toBe(true);
    await vi.waitFor(() => expect(scales()).toEqual(layered ? [8 / 3, 4 / 3] : [4 / 3]));
    expect(add).toHaveBeenCalledOnce();
  } finally { transport.close(); }
});

test("a small capture leaves room for the high layer, including after resize and live edits", async () => {
  const { add, transport } = setup(true, { canReceiveVideoLayers: true });
  let size = { width: 640, height: 360 };
  const source = track("video");
  source.getSettings = () => size;
  source.clone = () => Object.assign(track("video"), { getSettings: source.getSettings });
  const stream = new MediaStream([source]);
  const profile = { resolution: { width: 1920, height: 1080 }, maxFramerate: 30, maxBitrate: 5_000_000 };
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream, profile }]]));
    const sender = add.mock.results[0].value.sender;
    const rates = () => sender.getParameters().encodings.map((e: RTCRtpEncodingParameters) => e.maxBitrate);
    expect(add.mock.calls[0][1].sendEncodings?.map(e => e.maxBitrate)).toEqual([150_000, 5_000_000]);
    expect(configuredScreenCopyCost(stream, profile, undefined, true)).toBe(5_150_000);
    expect(configuredScreenCopyCost(stream, profile, undefined, true, true)).toBe(6_250_000);
    Object.assign(sender, { getStats: async () => new Map() });
    await transport.configureVideo("screen", profile);
    expect(rates()).toEqual([150_000, 5_000_000]);
    const write = vi.spyOn(sender, "setParameters").mockRejectedValueOnce(new Error("refused"));
    size = { width: 1280, height: 720 };
    await transport.screenLimited("screen");
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    await transport.screenLimited("screen");
    size = { width: 1920, height: 1080 };
    expect(transport.refreshScreenSize("screen")).toBe(true);
    await vi.waitFor(() => expect(rates()).toEqual([1_250_000, 5_000_000]));
    expect(write).toHaveBeenCalledTimes(2);
    size = { width: 360, height: 640 };
    await transport.screenLimited("screen");
    await vi.waitFor(() => expect(rates()).toEqual([150_000, 5_000_000]));
    await transport.configureVideo("screen", { ...profile, maxBitrate: 90_000 });
    expect(rates()).toEqual([90_000, 90_000]);
    expect(add).toHaveBeenCalledOnce();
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

test.each([["AV1", av1, "av1"], ["HEVC", h265, "h265"]] as const)("quality windows follow the selected picture and start fresh when %s replaces its floor", async (_, codec, family: BetterVideoCodec) => {
  const { add, transport, answer, offered, picture, candidate } = await offeredPicture([h264, vp8, codec], automaticVideoCodecPreference("h264", family));
  const report = (timestamp: number, seconds: number) => new Map([["video", {
    id: "video", type: "outbound-rtp", kind: "video", timestamp, targetBitrate: 1_000_000,
    qualityLimitationReason: "bandwidth",
    qualityLimitationDurations: { none: 0, cpu: 0, other: 0, bandwidth: seconds },
  }]]) as unknown as RTCStatsReport;
  const floor = add.mock.results[0].value.sender;
  const floorStats = vi.fn(async () => report(1_000, 1));
  const trialStats = vi.fn(async () => report(3_000, 3));
  Object.assign(floor, { getStats: floorStats });
  Object.assign(candidate.sender, { getStats: trialStats });
  try {
    expect(await transport.screenLimited("screen")).toBeNull();
    floorStats.mockResolvedValue(report(2_000, 2));
    expect(await transport.screenLimited("screen")).toEqual([1_000, 2_000, true]);

    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    expect(await transport.screenLimited("screen")).toEqual([1_000, 2_000, true]);
    expect(trialStats).not.toHaveBeenCalled();

    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(add.mock.results[0].value.stop).toHaveBeenCalledOnce());
    const floorReads = floorStats.mock.calls.length;
    expect(await transport.screenLimited("screen")).toBeNull();
    expect(floorStats).toHaveBeenCalledTimes(floorReads);
    trialStats.mockResolvedValue(report(4_000, 4));
    expect(await transport.screenLimited("screen")).toEqual([3_000, 4_000, true]);
  } finally { transport.close(); }
});

// The signal names no format. The sender chooses among what the candidate's section negotiated, a Native one from
// every family its endpoint lists, so the viewer prepares for each better format and its proof reads which arrives.
test.each([
  ["H265", [{ ...h265, payloadType: 49 }, { ...h264, payloadType: 102 }], [49]],
  ["AV1", [{ ...h264, payloadType: 102 }, { ...av1, payloadType: 45 }], [45]],
  ["two better families", [{ ...h265, payloadType: 49 }, { ...h264, payloadType: 102 }, { ...av1, payloadType: 45 }], [49, 45]],
  ["no better family", [{ ...h264, payloadType: 102 }], undefined],
] as const)("a viewer whose receiver negotiated %s for a better picture prepares its better formats or declines", async (_, codecs, payloadTypes) => {
  const picture = vi.fn(() => true);
  const { add, send, transport } = setup(true, { picture });
  const stream = new MediaStream([track("video")]);
  const incoming = { mid: "9", currentDirection: "recvonly", sender: { track: null },
    receiver: { track: stream.getVideoTracks()[0], getParameters: () => ({ codecs }) } };
  const pc = transport.pc as unknown as { getTransceivers(): unknown[]; setRemoteDescription(): Promise<void> };
  pc.getTransceivers = () => [...add.mock.results.map(result => result.value), incoming];
  pc.setRemoteDescription = async () => { transport.pc.ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent); };
  const offered: PictureSignal = { flowId: "screen", streamId: stream.id, exchangeId: "offered", state: "offered" };
  try {
    transport.signal({ exchangeId: "offered", description: { type: "offer", sdp: "offer" }, tracks: [{ flowId: "screen", streamId: "first" }], picture: offered });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ exchangeId: "offered" })));
    const answered: ChannelSignal = send.mock.calls.find(([signal]) => signal.exchangeId === "offered")![0];
    if (payloadTypes === undefined) {
      expect(picture).not.toHaveBeenCalled();
      expect(answered.picture).toBeUndefined();
    } else {
      expect(picture).toHaveBeenCalledWith(offered, stream, incoming.receiver, "9",
        payloadTypes.map(payloadType => expect.objectContaining({ payloadType })));
      expect(answered.picture).toEqual({ ...offered, state: "accepted" });
    }
  } finally { transport.close(); }
});

/** A screen sent to a Native receiver under manual AV1 (or HEVC), with its supply declared beside the compatible floor. */
function suppliedScreen(family: BetterVideoCodec = "av1") {
  const context = sharedScreen([vp8, h264, av1, h265], undefined, true, automaticVideoCodecPreference("h264", family)), { add, publish } = context;
  publish("hold");
  const [floor, , supply] = add.mock.results.map(result => result.value);
  const stream = (call: number) => ({ flowId: "screen", streamId: add.mock.calls[call][1].streams![0].id });
  return { ...context, floor, supply, flow: stream(0), supplied: { ...stream(2), family } };
}

// A Native receiver forwards a screen to a page of its own and proves a better picture there, so this side offers it no
// trial. Under manual AV1 or HEVC it declares its chosen supply, and the receiver asks for it by section direction.
test.each([
  ["av1", av1],
  ["h265", h265],
] as const)("a Native receiver is declared manual %s beside the compatible floor, and it sends once asked for", async (family, codec) => {
  const { add, transport, offer, answer, supply, flow, supplied } = suppliedScreen(family);
  try {
    expect(add.mock.calls.slice(2)).toEqual([
      ["video", expect.objectContaining({ direction: "sendonly", sendEncodings: [expect.objectContaining({ codec, maxBitrate: 4_000_000 })] })],
    ]);
    expect(supply.setCodecPreferences).toHaveBeenCalledWith([codec]);

    // The receiver's answer declines what it has not asked for.
    supply.currentDirection = "inactive";
    const declared = await offer();
    expect(declared.tracks).toEqual([flow, supplied]);
    expect(declared.picture).toBeUndefined();
    answer(declared);
    transport.signal({ exchangeId: "unasked", description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(transport.pc.localDescription?.type).toBe("answer"));
    expect(supply.sender.track).toBeNull();
    // What it has not asked for sends nothing, so the flow's rate is its floor's and its sound's.
    expect(transport.outgoingRateSenders("screen")).toHaveLength(2);

    // It asks for the supply by its own offer, and the answer to that starts it.
    supply.currentDirection = "sendonly";
    transport.signal({ exchangeId: "asked", description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(supply.sender.track).not.toBeNull());
    expect(transport.outgoingRateSenders("screen").map(({ sender }) => sender)).toContain(supply.sender);
    expect(add).toHaveBeenCalledTimes(3);
    // The flow's format is its floor's to change: a supply keeps the family it declared and is not asked.
    expect(await transport.configureVideoCodec("screen", "vp8", [family])).toEqual(["applied"]);
  } finally { transport.close(); }
});

test("a supply the receiver's answer rejects is withdrawn alone and not declared again, and Auto withdraws an active supply", async () => {
  const { add, send, outgoingFailed, transport, publish, offer, answer, floor, supply, flow } = suppliedScreen("h265");
  try {
    supply.currentDirection = "stopped";
    const sent = send.mock.calls.length;
    answer(await offer());
    // The flow names one stream fewer, so this side offers again by itself.
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 2));
    const next: ChannelSignal = send.mock.lastCall![0];
    expect(next.tracks).toEqual([flow]);
    expect(supply.stop).toHaveBeenCalledOnce();
    answer(next);
    publish("hold");
    expect(add).toHaveBeenCalledTimes(3);
    expect([floor.stop, outgoingFailed].map(spy => spy.mock.calls.length)).toEqual([0, 0]);

    // Switching to manual AV1 declares a fresh supply; switching live to Auto withdraws it cleanly.
    publish("hold", automaticVideoCodecPreference("h264", "av1"));
    expect(add).toHaveBeenCalledTimes(4);
    const film = add.mock.results[3].value;
    film.currentDirection = "sendonly";
    answer(await offer());
    await vi.waitFor(() => expect(film.sender.track).not.toBeNull());
    publish(null, automaticVideoCodecPreference("h264"));
    expect(film.stop).toHaveBeenCalledOnce();
    expect((await offer()).tracks).toEqual([flow]);
    expect(floor.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

// After a local offer that failed, the connection's own request for one is not heard: what the review changes asks.
test("supplies declared or withdrawn after a failed local offer are offered, and an unchanged refresh offers nothing", async () => {
  const { add, send, outgoingFailed, transport, publish, offer, answer } = sharedScreen([vp8, h264, av1, h265], undefined, true, automaticVideoCodecPreference("h264", "av1"));
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  const stream = (call: number) => ({ flowId: "screen", streamId: add.mock.calls[call][1].streams![0].id });
  const make = pc.createOffer;
  const refuse = () => pc.createOffer = vi.fn(async () => { throw new DOMException("local offer refused", "OperationError"); });
  const settled = async () => expect(await transport.configureVideoCodec("screen", "h264", ["av1"])).toEqual(["applied"]);
  try {
    // The flow is confirmed before its viewer goes on with it, so the offer that declares the supply can fail alone.
    publish(null);
    answer(await offer());
    publish("hold");
    expect(add).toHaveBeenCalledTimes(3);
    const firstRefusal = refuse();
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(add.mock.results[2].value.direction).toBe("inactive"));
    expect(add.mock.results[2].value.stop).not.toHaveBeenCalled();
    const sent = send.mock.calls.length;

    // The same source at the same settings is judged: nothing is declared and nothing offered.
    publish("hold");
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await settled();
    expect(firstRefusal).toHaveBeenCalledOnce();
    pc.createOffer = make;
    expect(add).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledTimes(sent);

    // Other settings are judged anew, and their declaration goes out without the connection asking.
    publish("hold", undefined, 60);
    expect(add).toHaveBeenCalledTimes(4);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    const declared: ChannelSignal = send.mock.lastCall![0];
    expect(declared.tracks).toEqual([stream(0), { ...stream(3), family: "av1" }]);
    const film = add.mock.results[3].value;
    film.currentDirection = "inactive";
    answer(declared);

    // An offer that fails with nothing new of theirs leaves it declared, and switching to Auto withdraws it aloud.
    const refused = refuse();
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(refused).toHaveBeenCalled());
    await settled();
    pc.createOffer = make;
    expect(film.stop).not.toHaveBeenCalled();
    publish(null, automaticVideoCodecPreference("h264"));
    expect(film.stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 2));
    expect(send.mock.lastCall![0].tracks).toEqual([stream(0)]);
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

// A supply its receiver gives up keeps its sender and its track and sends nothing: it has no rate until asked for again.
test("a supply its receiver gives up is left out of the flow's rate and resumes on the same track when asked for again", async () => {
  const { send, transport, offer, answer, supply } = suppliedScreen("av1");
  /** The receiver's own offer, which says by the section's direction whether it takes the supply. */
  const ask = async (exchangeId: string, direction: "sendonly" | "inactive") => {
    supply.currentDirection = direction;
    transport.signal({ exchangeId, description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(send.mock.lastCall![0]).toMatchObject({ exchangeId, description: { type: "answer" } }));
  };
  const rated = () => transport.outgoingRateSenders("screen").map(({ sender }) => sender);
  try {
    answer(await offer());
    await vi.waitFor(() => expect(supply.sender.track).not.toBeNull());
    const picture = supply.sender.track;
    expect(rated()).toContain(supply.sender);

    await ask("left", "inactive");
    expect(rated()).toHaveLength(2);
    expect(rated()).not.toContain(supply.sender);
    expect(supply.stop).not.toHaveBeenCalled();

    await ask("back", "sendonly");
    expect(supply.sender.track).toBe(picture);
    expect(rated()).toContain(supply.sender);
    expect(supply.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("receiver admits incoming picture offer without a decoder prediction when the candidate bitrate is unknown", async () => {
  const decodingInfo = vi.fn(async () => ({ supported: false, smooth: false, powerEfficient: false }));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  const picture = vi.fn(() => true);
  const { add, send, transport } = setup(true, { picture });
  const floorTrack = { ...track("video"), getSettings: () => ({ width: 3840, height: 2160, frameRate: 60 }) } as unknown as MediaStreamTrack;
  const floorStream = new MediaStream([floorTrack]);
  const candidateTrack = { ...track("video"), getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }) } as unknown as MediaStreamTrack;
  const candidateStream = new MediaStream([candidateTrack]);
  const incoming = { mid: "9", currentDirection: "recvonly", sender: { track: null },
    receiver: { track: candidateStream.getVideoTracks()[0], getParameters: () => ({ codecs: [{ ...av1, payloadType: 45 }] }) } };
  const pc = transport.pc as unknown as { getTransceivers(): unknown[]; setRemoteDescription(): Promise<void> };
  pc.getTransceivers = () => [...add.mock.results.map(result => result.value), incoming];
  pc.setRemoteDescription = async () => {
    transport.pc.ontrack?.({ streams: [floorStream] } as unknown as RTCTrackEvent);
    transport.pc.ontrack?.({ streams: [candidateStream] } as unknown as RTCTrackEvent);
  };
  const offered: PictureSignal = { flowId: "screen", streamId: candidateStream.id, exchangeId: "mc-unknown", state: "offered" };
  try {
    transport.signal({
      exchangeId: "mc-unknown",
      description: { type: "offer", sdp: "offer" },
      tracks: [{ flowId: "screen", streamId: floorStream.id }],
      picture: offered,
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ exchangeId: "mc-unknown" })));
    const answered: ChannelSignal = send.mock.calls.find(([signal]) => signal.exchangeId === "mc-unknown")![0];
    // Receiver track dimensions and frame rate do not reveal the sender's bitrate ceiling.
    expect(decodingInfo).not.toHaveBeenCalled();
    expect(picture).toHaveBeenCalledOnce();
    expect(answered.picture).toEqual({ ...offered, state: "accepted" });
  } finally { transport.close(); }
});

/** Real ChannelTransport + BrowserEncodingPool + BrowserEncodingOutput harness with keyed video frames and source audio. */
function livePoolTransportHarness(codecs: RTCRtpCodec[] = [vp8]) {
  vi.useFakeTimers();
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs }) });
  const carrierTracks: Array<{ requestFrame: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal("document", { createElement: () => ({
    width: 0, height: 0,
    getContext: () => ({ fillStyle: "", fillRect: () => undefined }),
    captureStream: () => {
      const carrierTrack = {
        kind: "video", readyState: "live", enabled: true, contentHint: "",
        stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: 16, height: 16 }),
      };
      carrierTracks.push(carrierTrack);
      return { getVideoTracks: () => [carrierTrack] };
    },
  }) });
  vi.stubGlobal("RTCEncodedVideoFrame", class {
    readonly data: ArrayBuffer;
    readonly type: RTCEncodedVideoFrame["type"];
    readonly timestamp: number;
    constructor(private readonly frame: RTCEncodedVideoFrame, options?: { metadata: { rtpTimestamp: number } }) {
      this.data = frame.data.slice(0);
      this.type = frame.type;
      this.timestamp = options?.metadata.rtpTimestamp ?? frame.timestamp;
    }
    getMetadata() { return this.frame.getMetadata(); }
  });
  vi.stubGlobal("MediaStream", class {
    readonly id = crypto.randomUUID();
    constructor(private tracks: MediaStreamTrack[] = []) {}
    getTracks() { return [...this.tracks]; }
    getVideoTracks() { return this.tracks.filter(item => item.kind === "video"); }
    addTrack(item: MediaStreamTrack) { this.tracks.push(item); }
    removeTrack(item: MediaStreamTrack) { this.tracks = this.tracks.filter(current => current !== item); }
  });

  type MockFrame = RTCEncodedVideoFrame;
  const makeFrame = (width: number, height: number, type: RTCEncodedVideoFrame["type"], timestamp: number, payloadType = 96): MockFrame => ({
    type, timestamp, data: new ArrayBuffer(16), getMetadata: () => ({ width, height, payloadType }),
  } as unknown as MockFrame);

  const producers = new Map<BrowserEncodingProducer, {
    onFrame: (frame: RTCEncodedVideoFrame) => void;
    budget: number; bytes: number; frames: number; fps: number;
  }>();
  vi.spyOn(BrowserEncodingProducer.prototype, "start").mockImplementation(async function (this: BrowserEncodingProducer, budget) {
    const onFrame = (this as unknown as { onFrame: (frame: RTCEncodedVideoFrame) => void }).onFrame;
    producers.set(this, { onFrame, budget: budget!, bytes: 0, frames: 0, fps: 30 });
  });
  vi.spyOn(BrowserEncodingProducer.prototype, "report").mockImplementation(async function (this: BrowserEncodingProducer) {
    const row = producers.get(this)!;
    row.bytes += row.fps > 0 ? 62_500 : 0;
    row.frames += row.fps / 2;
    return new Map([
      ["video", { id: "video", timestamp: Date.now(), type: "outbound-rtp", kind: "video", codecId: "codec",
        bytesSent: row.bytes, framesEncoded: row.frames, frameWidth: 1920, frameHeight: 1080,
        targetBitrate: row.budget, qualityLimitationReason: "none" }],
      ["codec", { id: "codec", timestamp: Date.now(), type: "codec", ...codecs[0] }],
    ]) as unknown as RTCStatsReport;
  });
  vi.spyOn(BrowserEncodingProducer.prototype, "requestKey").mockResolvedValue();
  vi.spyOn(BrowserEncodingProducer.prototype, "update").mockImplementation(async function (this: BrowserEncodingProducer, _profile, budget) {
    producers.get(this)!.budget = budget;
  });
  vi.spyOn(BrowserEncodingProducer.prototype, "setPaused").mockImplementation(() => undefined);
  vi.spyOn(BrowserEncodingProducer.prototype, "dispose").mockImplementation(() => undefined);

  type WireSender = {
    track: MediaStreamTrack | null;
    stream?: MediaStream;
    setStreams(): void;
    replaceTrack: ReturnType<typeof vi.fn<(next: MediaStreamTrack | null) => Promise<void>>>;
    getParameters: ReturnType<typeof vi.fn<() => RTCRtpSendParameters>>;
    setParameters: ReturnType<typeof vi.fn<(next: RTCRtpSendParameters) => Promise<void>>>;
    getStats: ReturnType<typeof vi.fn<() => Promise<RTCStatsReport>>>;
    createEncodedStreams: () => { readable: ReadableStream<MockFrame>; writable: WritableStream<MockFrame> };
    written: MockFrame[];
    emitOwnFrame: (frame: MockFrame) => Promise<void>;
    framesEncoded: number;
  };
  vi.stubGlobal("RTCPeerConnection", class extends EventTarget {
    signalingState = "stable";
    connectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    private transceivers: Array<{ sender: WireSender; receiver: { track: { kind: string } }; mid: string | null;
      currentDirection?: RTCRtpTransceiverDirection; setCodecPreferences: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
    addTransceiver = vi.fn((media: MediaStreamTrack | "video", init: RTCRtpTransceiverInit) => {
      let parameters: Omit<RTCRtpSendParameters, "codecs" | "headerExtensions" | "rtcp" | "transactionId"> = { encodings: init.sendEncodings ?? [{}] };
      const pipe = new TransformStream<MockFrame>();
      const writer = pipe.writable.getWriter();
      const written: MockFrame[] = [];
      const sender: WireSender = {
        track: typeof media === "string" ? null : media,
        stream: init.streams?.[0],
        setStreams() {},
        replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => { sender.track = next; }),
        getParameters: vi.fn((): RTCRtpSendParameters => ({
          ...parameters, transactionId: "tx", headerExtensions: [], rtcp: {},
          encodings: parameters.encodings.map(entry => ({ ...entry })),
          codecs: codecs.map((entry, index) => ({ payloadType: 96 + index, ...entry })),
        })),
        setParameters: vi.fn(async ({ codecs: _, ...next }: RTCRtpSendParameters) => { parameters = next; }),
        getStats: vi.fn(async () => new Map([
          ["video", { id: "video", timestamp: Date.now(), type: "outbound-rtp", kind: "video", codecId: "codec",
            active: true, targetBitrate: 5_000_000, frameWidth: 1920, frameHeight: 1080, framesPerSecond: 30,
            framesEncoded: sender.framesEncoded }],
          ["codec", { id: "codec", timestamp: Date.now(), type: "codec", ...codecs[0] }],
        ]) as unknown as RTCStatsReport),
        createEncodedStreams: () => ({
          readable: pipe.readable,
          writable: new WritableStream<MockFrame>({ write: (value) => { written.push(value); } }),
        }),
        written,
        emitOwnFrame: async (value: MockFrame) => {
          await writer.write(value);
          await vi.advanceTimersByTimeAsync(0);
        },
        framesEncoded: 0,
      };
      const transceiver = {
        sender, receiver: { track: { kind: typeof media === "string" ? media : media.kind } },
        mid: null as string | null, currentDirection: init.direction as RTCRtpTransceiverDirection | undefined,
        setCodecPreferences: vi.fn(),
        stop: vi.fn(() => { transceiver.currentDirection = "stopped"; sender.track = null; }),
      };
      this.transceivers.push(transceiver);
      return transceiver;
    });
    getTransceivers() { return [...this.transceivers]; }
    getSenders() { return this.transceivers.map(item => item.sender); }
    getReceivers() { return this.transceivers.map(item => item.receiver); }
    removeTrack(sender: { track: MediaStreamTrack | null }) { sender.track = null; }
    async setRemoteDescription(value: RTCSessionDescriptionInit) {
      if (value.type === "answer") this.signalingState = "stable";
    }
    async createAnswer() { return { type: "answer", sdp: "answer" }; }
    async setLocalDescription(value: RTCSessionDescriptionInit) {
      this.localDescription = value;
      if (value.type === "offer") {
        this.signalingState = "have-local-offer";
        this.getTransceivers().forEach((transceiver, index) => { transceiver.mid ??= String(index); });
      }
    }
    async createOffer() { return { type: "offer", sdp: "offer" }; }
    close() {}
  });

  const makeVideoTrack = (id = "video"): MediaStreamTrack => {
    const clone = () => Object.assign(new EventTarget(), {
      id: `${id}-clone`, kind: "video", readyState: "live", enabled: true, contentHint: "motion",
      clone, stop: vi.fn(), getSettings: () => ({ width: 1920, height: 1080 }),
      applyConstraints: vi.fn(async () => undefined),
    });
    return clone() as unknown as MediaStreamTrack;
  };
  const makeAudioTrack = (id = "audio"): MediaStreamTrack => Object.assign(new EventTarget(), {
    id, kind: "audio", readyState: "live", enabled: true, contentHint: "music",
    stop: vi.fn(), getSettings: () => ({}),
  }) as unknown as MediaStreamTrack;

  const pool = new BrowserEncodingPool();
  const profile: VideoSenderProfile = {
    resolution: { width: 1920, height: 1080 }, maxFramerate: 30, maxBitrate: 5_000_000,
    degradationPreference: "balanced",
  };
  const createPeer = (video: MediaStreamTrack, audio: MediaStreamTrack, { paused = false, pooled = true } = {}) => {
    const outgoingFailed = vi.fn(), failed = vi.fn();
    let transport!: ChannelTransport;
    transport = new ChannelTransport({
      polite: true, iceServers: [], videoPool: pooled ? pool : undefined,
      send(signal) {
        if (signal.description?.type === "offer") {
          queueMicrotask(() => transport.signal({
            exchangeId: signal.exchangeId,
            description: { type: "answer", sdp: "answer" },
          }));
        }
      },
      receive() {}, connected() {}, roomData() {},
      failed, outgoingFailed,
    });
    transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused }],
    ]));
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    const videoSender = transport.pc.getSenders()[0] as unknown as WireSender;
    const audioSender = transport.pc.getSenders()[1] as unknown as WireSender;
    const carrierTrack = carrierTracks.at(-1)!;
    return { transport, videoSender, audioSender, carrierTrack, outgoingFailed, failed };
  };

  return { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer };
}

test.each(["replace-refused", "mismatch", "restore-failed"] as const)(
  "failed optional carrier adoption preserves ordinary track, sender parameters and audio when restorable (%s)",
  async (mode) => {
    const { pool, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
    const video = makeVideoTrack(), audio = makeAudioTrack();
    const peerA = createPeer(video, audio);
    const peerB = createPeer(video, audio);
    try {
      peerA.videoSender.framesEncoded = 5;
      peerB.videoSender.framesEncoded = 5;
      await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
      await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
      await vi.advanceTimersByTimeAsync(1_000);
      const ordinaryTrack = peerA.videoSender.track;
      expect(ordinaryTrack?.getSettings().width).toBe(1920);
      expect(peerA.audioSender.track).toBe(audio);
      expect(producers.size).toBe(1);
      const [producer, row] = [...producers][0];

      if (mode === "replace-refused") {
        peerA.videoSender.replaceTrack.mockRejectedValueOnce(new Error("carrier track swap refused"));
      } else if (mode === "mismatch") {
        const realSet = peerA.videoSender.setParameters.getMockImplementation()!;
        peerA.videoSender.setParameters.mockImplementationOnce(async (next: RTCRtpSendParameters) => {
          const partial = structuredClone(next);
          partial.encodings[0].scaleResolutionDownBy = 2;
          await realSet(partial);
        });
      } else {
        peerA.videoSender.setParameters.mockRejectedValueOnce(new Error("carrier params refused"));
        const realReplace = peerA.videoSender.replaceTrack.getMockImplementation()!;
        peerA.videoSender.replaceTrack
          .mockImplementationOnce(realReplace)
          .mockRejectedValueOnce(new Error("restore ordinary track failed"));
      }

      await vi.advanceTimersByTimeAsync(1_000);
      row.onFrame(makeFrame(1920, 1080, "key", 200));
      await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
      await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
      await vi.advanceTimersByTimeAsync(500);

      // Healthy sibling keeps the shared producer regardless of peerA's carrier refusal.
      expect(peerB.videoSender.track?.getSettings().width).toBe(16);
      expect(producer.dispose).not.toHaveBeenCalled();

      if (mode === "restore-failed") {
        expect(peerA.outgoingFailed).toHaveBeenCalledWith("screen");
      } else {
        expect(peerA.outgoingFailed).not.toHaveBeenCalled();
        expect(peerA.failed).not.toHaveBeenCalled();
        expect(peerA.audioSender.track).toBe(audio);
        expect(audio.stop).not.toHaveBeenCalled();
        expect(peerA.videoSender.track).toBe(ordinaryTrack);
        expect(peerA.videoSender.getParameters().encodings[0].maxFramerate).toBe(30);
        expect(peerA.videoSender.getParameters().degradationPreference).toBe("balanced");
        await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 300));
        expect(peerA.videoSender.written.at(-1)?.timestamp).toBe(300);
      }
    } finally {
      peerA.transport.close();
      peerB.transport.close();
      pool.dispose();
    }
  },
);

test("1->2->1 flow keeps warm-singleton producer clocking queued pictures across quiet-screen quality edits and retires cleanly on source replacement", async () => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack("first"), audio = makeAudioTrack();
  const peerA = createPeer(video, audio);
  let peerB: ReturnType<typeof createPeer> | undefined;
  try {
    // N=1: stays ordinary with zero producers; real frames write cleanly and audio stays attached.
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 100));
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 133));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(producers.size).toBe(0);
    expect(peerA.videoSender.written.map(frame => [frame.type, frame.timestamp])).toEqual([["key", 100], ["delta", 133]]);
    expect(peerA.videoSender.track?.getSettings().width).toBe(1920);
    expect(peerA.audioSender.track).toBe(audio);

    // N=2: second established ordinary viewer joins -> one shared producer starts and both adopt the 16x16 carrier on a real keyframe.
    peerB = createPeer(video, audio);
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 200));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(producers.size).toBe(1);
    const [producer, row] = [...producers][0];
    row.onFrame(makeFrame(1920, 1080, "key", 300));
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 300));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 300));
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.track?.getSettings().width).toBe(16);
    expect(peerB.videoSender.track?.getSettings().width).toBe(16);
    expect(peerA.audioSender.track).toBe(audio);
    expect(peerB.audioSender.track).toBe(audio);

    // N=2->1: peerB leaves -> peerA retains the working producer and Canvas carrier with continuous clocking (no dead pending-ordinary state).
    peerB.transport.close();
    peerB = undefined;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(peerA.videoSender.track?.getSettings().width).toBe(16);
    expect(producer.dispose).not.toHaveBeenCalled();

    peerA.carrierTrack.requestFrame.mockClear();
    const writtenBefore = peerA.videoSender.written.length;
    row.onFrame(makeFrame(1920, 1080, "delta", 400));
    expect(peerA.carrierTrack.requestFrame).toHaveBeenCalledOnce();
    await peerA.videoSender.emitOwnFrame(makeFrame(16, 16, "delta", 400));
    expect(peerA.videoSender.written.length).toBe(writtenBefore + 1);

    // Quiet-screen live quality edit updates the retained warm singleton in place without timing out.
    row.fps = 0;
    const editedProfile = { ...profile, maxFramerate: 60 };
    const editing = peerA.transport.configureVideo("screen", editedProfile);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(editing).resolves.toBeUndefined();
    expect(producer.update).toHaveBeenLastCalledWith(editedProfile, 5_000_000);
    expect(peerA.videoSender.track?.getSettings().width).toBe(16);
    expect(producer.dispose).not.toHaveBeenCalled();

    // Normal lifecycle retirement (source replacement) disposes the producer and returns safely on an ordinary keyframe.
    const nextVideo = makeVideoTrack("second");
    peerA.transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: new MediaStream([nextVideo, audio]), profile: editedProfile }],
    ]));
    await vi.advanceTimersByTimeAsync(0);
    expect(producer.dispose).toHaveBeenCalledOnce();
    expect(peerA.videoSender.track?.getSettings().width).toBe(1920);
    const writtenAtReturn = peerA.videoSender.written.length;
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 500));
    expect(peerA.videoSender.written.length).toBe(writtenAtReturn);
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 533));
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 566));
    expect(peerA.videoSender.written.slice(-2).map(frame => [frame.type, frame.timestamp])).toEqual([["key", 533], ["delta", 566]]);
    expect(peerA.audioSender.track).toBe(audio);
    expect(audio.stop).not.toHaveBeenCalled();
    expect(peerA.outgoingFailed).not.toHaveBeenCalled();
    expect(peerA.failed).not.toHaveBeenCalled();
  } finally {
    peerA.transport.close();
    peerB?.transport.close();
    pool.dispose();
  }
});

test.each(["initially paused", "four frames", "finished", "replacement"] as const)(
  "ordinary video resumes only the current source's unfinished startup (%s)", async scenario => {
    const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
    const first = makeVideoTrack("first"), audio = makeAudioTrack();
    // Isolate startup sampling from the pool's independent budget polling.
    const { transport, videoSender, outgoingFailed } = createPeer(first, audio, {
      paused: scenario === "initially paused", pooled: false,
    });
    const update = async (video: MediaStreamTrack, paused: boolean) => {
      transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused }]]));
      await vi.advanceTimersByTimeAsync(0);
    };
    const preference = () => videoSender.getParameters().degradationPreference;
    try {
      await vi.advanceTimersByTimeAsync(0);
      let late: ((report: RTCStatsReport) => void) | undefined;
      if (scenario !== "initially paused") {
        videoSender.framesEncoded = scenario === "four frames" ? 4 : 100;
        await vi.advanceTimersByTimeAsync(500);
        expect(preference()).toBe(scenario === "four frames" ? "maintain-resolution" : "balanced");
        if (scenario === "four frames") {
          videoSender.getStats.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
          await vi.advanceTimersByTimeAsync(500);
          expect(late).toBeDefined();
        }
        await update(first, true);
      }
      const current = scenario === "replacement" ? makeVideoTrack("second") : first;
      if (current !== first) await update(current, true);
      videoSender.getStats.mockClear();
      await vi.advanceTimersByTimeAsync(1500);
      expect(videoSender.getStats).not.toHaveBeenCalled();
      await update(current, false);
      // A report still in flight when paused cannot finish the resumed observation.
      late?.(new Map([["video", { type: "outbound-rtp", kind: "video", framesEncoded: 5 }]]) as unknown as RTCStatsReport);
      await vi.advanceTimersByTimeAsync(0);
      expect(preference()).toBe(scenario === "finished" ? "balanced" : "maintain-resolution");
      if (scenario !== "finished") {
        const baseline = scenario === "replacement" ? 100 : 0;
        videoSender.framesEncoded = baseline + 4;
        await vi.advanceTimersByTimeAsync(500);
        expect(preference()).toBe("maintain-resolution");
        videoSender.framesEncoded++;
        await vi.advanceTimersByTimeAsync(500);
        expect(preference()).toBe("balanced");
      }
      expect(outgoingFailed).not.toHaveBeenCalled();
    } finally {
      transport.close();
      pool.dispose();
    }
  },
);

test("raw-starting pooled senders preserve five-frame startup protection on initial send, ordinary-to-ordinary and carrier-to-ordinary replacement, and keep startup across audio-only updates", async () => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const firstVideo = makeVideoTrack("first"), audio = makeAudioTrack("audio-1");
  const peerA = createPeer(firstVideo, audio);
  let peerB: ReturnType<typeof createPeer> | undefined;
  try {
    // 1. Initial solo raw send holds maintain-resolution until 5 encoded frames.
    await vi.advanceTimersByTimeAsync(0);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 4;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 5;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("balanced");

    // 2. Ordinary-to-ordinary source replacement while solo arms a fresh five-new-frames startup baseline.
    peerA.videoSender.framesEncoded = 100;
    const secondVideo = makeVideoTrack("second");
    peerA.transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: new MediaStream([secondVideo, audio]), profile }],
    ]));
    await vi.advanceTimersByTimeAsync(0);
    expect(peerA.videoSender.track?.getSettings().width).toBe(1920);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 104;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 105;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("balanced");

    // 3. Audio-only replacement with the same video source preserves existing startup evidence.
    peerA.videoSender.framesEncoded = 200;
    const thirdVideo = makeVideoTrack("third");
    peerA.transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: new MediaStream([thirdVideo, audio]), profile }],
    ]));
    await vi.advanceTimersByTimeAsync(0);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    const videoTrackBeforeAudioEdit = peerA.videoSender.track;
    peerA.videoSender.framesEncoded = 203;
    const nextAudio = makeAudioTrack("audio-2");
    peerA.transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: new MediaStream([thirdVideo, nextAudio]), profile }],
    ]));
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.track).toBe(videoTrackBeforeAudioEdit);
    expect(peerA.audioSender.track).toBe(nextAudio);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 205;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("balanced");

    // 4. Carrier-to-ordinary source replacement also arms a fresh five-new-frames startup baseline.
    peerB = createPeer(thirdVideo, nextAudio);
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 100));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 100));
    await vi.advanceTimersByTimeAsync(2_000);
    const [, row] = [...producers][0];
    row.onFrame(makeFrame(1920, 1080, "key", 200));
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.track?.getSettings().width).toBe(16);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-framerate");

    peerB.transport.close();
    peerB = undefined;
    peerA.videoSender.framesEncoded = 300;
    const fourthVideo = makeVideoTrack("fourth");
    peerA.transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: new MediaStream([fourthVideo, nextAudio]), profile }],
    ]));
    await vi.advanceTimersByTimeAsync(0);
    expect(peerA.videoSender.track?.getSettings().width).toBe(1920);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 304;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 305;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("balanced");
    expect(peerA.outgoingFailed).not.toHaveBeenCalled();
  } finally {
    peerA.transport.close();
    peerB?.transport.close();
    pool.dispose();
  }
});

test("ordinary-to-carrier adoption applies carrier scale 1 after replaceTrack, suppresses the 16x16 resize keyframe, and preserves ordinary scale on restore", async () => {
  const { pool, producers, makeFrame, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const audio = makeAudioTrack("audio");
  const make4kTrack = (): MediaStreamTrack => {
    const clone = () => Object.assign(new EventTarget(), {
      id: "uhd-clone", kind: "video", readyState: "live", enabled: true, contentHint: "motion",
      clone, stop: vi.fn(), getSettings: () => ({ width: 3840, height: 2160 }),
      applyConstraints: vi.fn(async () => undefined),
    });
    return clone() as unknown as MediaStreamTrack;
  };
  const source4k = make4kTrack();
  const peerA = createPeer(source4k, audio);
  const peerB = createPeer(source4k, audio);
  try {
    peerA.videoSender.framesEncoded = 5;
    peerB.videoSender.framesEncoded = 5;
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(producers.size).toBe(1);
    const [producer, row] = [...producers][0];

    // Fail peerB's carrier parameter write after replaceTrack so it restores its 3840x2160 ordinary track (scale 2 against 1080p ceiling).
    const realSetB = peerB.videoSender.setParameters.getMockImplementation()!;
    peerB.videoSender.setParameters.mockImplementationOnce(async (next: RTCRtpSendParameters) => {
      const partial = structuredClone(next);
      partial.encodings[0].scaleResolutionDownBy = 4;
      await realSetB(partial);
    });

    // Simulate WebRTC emitting the 16x16 resize keyframe on peerA as part of replaceTrack(carrierTrack).
    const realReplaceA = peerA.videoSender.replaceTrack.getMockImplementation()!;
    peerA.videoSender.replaceTrack.mockImplementationOnce(async (next) => {
      await realReplaceA(next);
      row.onFrame(makeFrame(1920, 1080, "delta", 250));
      await peerA.videoSender.emitOwnFrame(makeFrame(16, 16, "key", 250));
    });

    vi.mocked(producer.requestKey).mockClear();
    row.onFrame(makeFrame(1920, 1080, "key", 200));
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
    await vi.advanceTimersByTimeAsync(500);

    // Fix 3: peerA read carrierScale() AFTER replaceTrack(encoded.track), so scaleResolutionDownBy is 1 (not 3840/16 = 240!).
    expect(peerA.videoSender.track?.getSettings().width).toBe(16);
    expect(peerA.videoSender.getParameters().encodings[0].scaleResolutionDownBy).toBe(1);
    // Fix 3 restore: peerB restored its 4K ordinary track with ordinary scale 2.
    expect(peerB.videoSender.track?.getSettings().width).toBe(3840);
    expect(peerB.videoSender.getParameters().encodings[0].scaleResolutionDownBy).toBe(2);
    // Fix 1: the 16x16 resize keyframe did NOT invoke producer.requestKey() a second time.
    expect(producer.requestKey).not.toHaveBeenCalled();

    // Fix 1 real PLI: a subsequent 16x16 keyframe on the carrier DOES invoke producer.requestKey().
    row.onFrame(makeFrame(1920, 1080, "delta", 300));
    await peerA.videoSender.emitOwnFrame(makeFrame(16, 16, "key", 300));
    expect(producer.requestKey).toHaveBeenCalledOnce();
  } finally {
    peerA.transport.close();
    peerB.transport.close();
    pool.dispose();
  }
});

test("pause landing after selection starts before wire commit keeps the prepared producer across pause and resume", async () => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack("pause-race"), audio = makeAudioTrack("audio");
  const peerA = createPeer(video, audio);
  const peerB = createPeer(video, audio);
  let active = true;
  for (const peer of [peerA, peerB]) {
    const baseStats = peer.videoSender.getStats.getMockImplementation()!;
    peer.videoSender.getStats.mockImplementation(async () => {
      const report = await baseStats();
      (report.get("video") as Record<string, unknown>).active = active;
      return report;
    });
  }
  try {
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(producers.size).toBe(1);
    const [producer, row] = [...producers][0];
    // Both peers have entered pending.selecting (requestKey called), before any producer keyframe commits.
    expect(producer.requestKey).toHaveBeenCalledTimes(2);
    expect(peerA.videoSender.track?.getSettings().width).toBe(1920);
    expect(peerB.videoSender.track?.getSettings().width).toBe(1920);

    // Pause before wire commit and poll inactive stats so member.budget clears to undefined.
    active = false;
    peerA.transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused: true }]]));
    peerB.transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused: true }]]));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(producer.dispose).not.toHaveBeenCalled();

    // Resume: before the next 500ms poll refreshes member.budget, an immediate producer keyframe must NOT trigger a premature rejection/teardown.
    vi.mocked(producer.requestKey).mockClear();
    active = true;
    peerA.transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused: false }]]));
    peerB.transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused: false }]]));
    expect(producer.requestKey).not.toHaveBeenCalled();
    row.onFrame(makeFrame(1920, 1080, "key", 300));
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 300));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 300));
    expect(producer.dispose).not.toHaveBeenCalled();

    // After the next poll refreshes real post-resume grants, both peers adopt the SAME prepared producer cleanly.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(producers.size).toBe(1);
    expect(producer.requestKey).toHaveBeenCalledTimes(2);
    row.onFrame(makeFrame(1920, 1080, "key", 400));
    await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 400));
    await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 400));
    await vi.advanceTimersByTimeAsync(500);
    expect(producers.size).toBe(1);
    expect(producer.dispose).not.toHaveBeenCalled();
    expect(peerA.videoSender.track?.getSettings().width).toBe(16);
    expect(peerB.videoSender.track?.getSettings().width).toBe(16);
  } finally {
    peerA.transport.close();
    peerB.transport.close();
    pool.dispose();
  }
});

test.each(["replace-refused", "mismatch", "restore-failed"] as const)(
  "refused lone profile-divergence ordinary switch restores carrier and audio without failSender, while restore failure fails the sender (%s)",
  async (mode) => {
    const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
    const video = makeVideoTrack("profile-refuse"), audio = makeAudioTrack("audio");
    const peerA = createPeer(video, audio);
    const peerB = createPeer(video, audio);
    try {
      peerA.videoSender.framesEncoded = 5;
      peerB.videoSender.framesEncoded = 5;
      await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
      await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(producers.size).toBe(1);
      const [producer, row] = [...producers][0];
      row.onFrame(makeFrame(1920, 1080, "key", 200));
      await peerA.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
      await peerB.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
      await vi.advanceTimersByTimeAsync(500);
      expect(peerA.videoSender.track?.getSettings().width).toBe(16);
      expect(peerB.videoSender.track?.getSettings().width).toBe(16);
      expect(peerA.audioSender.track).toBe(audio);

      const realReplace = peerA.videoSender.replaceTrack.getMockImplementation()!;
      const realSet = peerA.videoSender.setParameters.getMockImplementation()!;
      if (mode === "replace-refused") {
        peerA.videoSender.replaceTrack.mockRejectedValue(new Error("ordinary track swap refused"));
      } else if (mode === "mismatch") {
        peerA.videoSender.setParameters.mockImplementation(async (next: RTCRtpSendParameters) => {
          const applied = structuredClone(next);
          if (applied.encodings[0].maxFramerate !== undefined) applied.encodings[0].maxFramerate = 15;
          await realSet(applied);
        });
      } else {
        peerA.videoSender.setParameters.mockRejectedValueOnce(new Error("ordinary params refused"));
        peerA.videoSender.replaceTrack
          .mockImplementationOnce(realReplace)
          .mockRejectedValueOnce(new Error("restore carrier track failed"));
      }

      const editedProfile = { ...profile, maxFramerate: 60 };
      const editing = peerA.transport.configureVideo("screen", editedProfile);
      const rejection = mode === "restore-failed"
        ? expect(editing).rejects.toMatchObject({ name: "AbortError" })
        : expect(editing).rejects.toThrow("capture_quality_unsupported");
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;

      // Healthy sibling retains the shared producer in every outcome.
      expect(peerB.videoSender.track?.getSettings().width).toBe(16);
      expect(producer.dispose).not.toHaveBeenCalled();

      if (mode === "restore-failed") {
        expect(peerA.outgoingFailed).toHaveBeenCalledWith("screen");
      } else {
        expect(peerA.outgoingFailed).not.toHaveBeenCalled();
        expect(peerA.failed).not.toHaveBeenCalled();
        expect(peerA.videoSender.track?.getSettings().width).toBe(16);
        expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-framerate");
        expect(peerA.videoSender.getParameters().encodings[0].scaleResolutionDownBy).toBe(1);
        expect(peerA.audioSender.track).toBe(audio);
        expect(audio.stop).not.toHaveBeenCalled();

        // Rollback succeeds cleanly and subsequent polls do not retry the refused ordinary switch.
        const replaceCalls = peerA.videoSender.replaceTrack.mock.calls.length;
        await expect(peerA.transport.configureVideo("screen", profile)).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(peerA.videoSender.replaceTrack).toHaveBeenCalledTimes(replaceCalls);
        expect(peerA.outgoingFailed).not.toHaveBeenCalled();

        const writtenBefore = peerA.videoSender.written.length;
        row.onFrame(makeFrame(1920, 1080, "delta", 400));
        await peerA.videoSender.emitOwnFrame(makeFrame(16, 16, "delta", 400));
        expect(peerA.videoSender.written.length).toBe(writtenBefore + 1);
      }
    } finally {
      peerA.transport.close();
      peerB.transport.close();
      pool.dispose();
    }
  },
);

test("live quality edits update isolated cloned display tracks before sender parameters and roll back on failure", async () => {
  const { add, transport } = setup(true);
  const cancel = vi.fn();
  vi.stubGlobal("MediaStreamTrackProcessor", vi.fn(function () {
    return { readable: new ReadableStream<VideoFrame>({ start() {}, cancel }) };
  }));
  class Generator extends EventTarget {
    readonly kind = "video";
    enabled = true;
    contentHint = "motion";
    readyState = "live";
    writable = new WritableStream<VideoFrame>({ write(frame) { frame.close(); } });
    stop = vi.fn(() => { this.readyState = "ended"; });
    applyConstraints = vi.fn(async () => undefined);
    getSettings() { return { width: 1920, height: 1080 }; }
    getCapabilities() { return {}; }
  }
  vi.stubGlobal("MediaStreamTrackGenerator", Generator);

  const clones: Array<{
    settings: MediaTrackSettings;
    constraints: MediaTrackConstraints;
    contentHint: string;
    applyConstraints: ReturnType<typeof vi.fn>;
  }> = [];
  const makeDisplayTrack = (initial: MediaTrackSettings, constraints: MediaTrackConstraints) => {
    const state = {
      kind: "video" as const,
      enabled: true,
      contentHint: "motion",
      readyState: "live",
      settings: { ...initial },
      constraints: { ...constraints },
      stop: vi.fn(() => { state.readyState = "ended"; }),
      getSettings() { return state.settings; },
      getConstraints() { return state.constraints; },
      getCapabilities() { return { width: { min: 1, max: 1920 }, height: { min: 1, max: 1080 }, frameRate: { min: 1, max: 60 } }; },
      applyConstraints: vi.fn(async (next: MediaTrackConstraints) => {
        state.constraints = next;
        const width = typeof next.width === "object" ? next.width.max : undefined;
        const height = typeof next.height === "object" ? next.height.max : undefined;
        if (width && height) state.settings = { ...state.settings, width, height };
      }),
      clone() {
        const copy = makeDisplayTrack(state.settings, state.constraints);
        clones.push(copy);
        return copy;
      },
    };
    return state;
  };
  const source = makeDisplayTrack(
    { displaySurface: "monitor", width: 1280, height: 720 },
    { width: { max: 1280 }, height: { max: 720 }, frameRate: { ideal: 30, max: 30 } },
  );
  const low: VideoSenderProfile = {
    resolution: { width: 1280, height: 720 }, maxFramerate: 30, maxBitrate: 3_000_000,
    degradationPreference: "balanced", displaySource: true,
  };
  const high: VideoSenderProfile = {
    resolution: { width: 1920, height: 1080 }, maxFramerate: 60, maxBitrate: 8_000_000,
    degradationPreference: "maintain-resolution", displaySource: true,
  };
  try {
    transport.setOutgoing(new Map([["screen", {
      kind: "screen", stream: new MediaStream([source as unknown as MediaStreamTrack]), profile: low,
    }]]));
    const sender = add.mock.results[0]!.value.sender;
    const input = clones[0]!;
    await vi.waitFor(() => expect(input.applyConstraints).toHaveBeenCalledTimes(1));
    input.applyConstraints.mockClear();

    // Upgrading 720p30 -> 1080p60 lifts the cloned input's capture ceiling and syncs contentHint.
    await transport.configureVideo("screen", high);
    expect(input.applyConstraints).toHaveBeenCalledExactlyOnceWith({
      width: { max: 1920 }, height: { max: 1080 }, frameRate: { min: 1, ideal: 60, max: 60 },
    });
    expect(sender.track.contentHint).toBe("detail");
    expect(input.contentHint).toBe("detail");
    expect(sender.getParameters().encodings[0]).toMatchObject({
      maxBitrate: 8_000_000, maxFramerate: 60, scaleResolutionDownBy: 1,
    });

    // Bitrate-only edits do not re-apply capture constraints on the cloned input.
    await transport.configureVideo("screen", { ...high, maxBitrate: 6_000_000 });
    expect(input.applyConstraints).toHaveBeenCalledTimes(1);

    // Downgrading 1080p60 -> 720p30 updates input settings before configureVideoSender computes scale.
    await transport.configureVideo("screen", low);
    expect(input.applyConstraints).toHaveBeenCalledTimes(2);
    expect(input.applyConstraints).toHaveBeenLastCalledWith({
      width: { max: 1280 }, height: { max: 720 }, frameRate: { min: 1, ideal: 30, max: 30 },
    });
    expect(sender.getParameters().encodings[0]).toMatchObject({
      maxFramerate: 30, scaleResolutionDownBy: 1,
    });
    expect(sender.track.contentHint).toBe("motion");
    expect(input.contentHint).toBe("motion");

    // Failed sender parameter write rolls back the cloned input constraints when the caller restores the previous profile.
    const originalSet = sender.setParameters.bind(sender);
    sender.setParameters = vi.fn().mockRejectedValueOnce(new Error("sender rejected")).mockImplementation(originalSet);
    await expect(transport.configureVideo("screen", high)).rejects.toThrow("sender rejected");
    expect(input.applyConstraints).toHaveBeenLastCalledWith({
      width: { max: 1920 }, height: { max: 1080 }, frameRate: { min: 1, ideal: 60, max: 60 },
    });
    await transport.configureVideo("screen", low);
    expect(input.applyConstraints).toHaveBeenLastCalledWith({
      width: { max: 1280 }, height: { max: 720 }, frameRate: { min: 1, ideal: 30, max: 30 },
    });
  } finally {
    transport.close();
  }
});

test("live quality edits update plain cloned tracks, catch up after late SDP negotiation, and skip unconstrained remote tracks", async () => {
  const { add, transport } = setup(true);
  const clones: Array<ReturnType<typeof makeTrack>> = [];
  const makeTrack = (capabilities: MediaTrackCapabilities) => {
    const item = {
      kind: "video" as const,
      enabled: true,
      contentHint: "motion",
      readyState: "live",
      stop: vi.fn(),
      getSettings: () => ({ width: 1280, height: 720 }),
      getCapabilities: () => capabilities,
      applyConstraints: vi.fn(async () => undefined),
      clone() {
        const copy = makeTrack(capabilities);
        clones.push(copy);
        return copy;
      },
    };
    return item;
  };
  const low: VideoSenderProfile = {
    resolution: { width: 1280, height: 720 }, maxFramerate: 30, maxBitrate: 3_000_000, degradationPreference: "balanced",
  };
  const high: VideoSenderProfile = {
    resolution: { width: 1920, height: 1080 }, maxFramerate: 60, maxBitrate: 8_000_000, degradationPreference: "balanced",
  };
  try {
    // 1. Plain local clone (no Processor/Generator) whose sender has no encodings during the edit catches up once negotiated.
    const localSource = makeTrack({ width: { min: 1, max: 1920 }, height: { min: 1, max: 1080 }, frameRate: { min: 1, max: 60 } });
    const remoteSource = makeTrack({});
    transport.setOutgoing(new Map([
      ["local", { kind: "screen", stream: new MediaStream([localSource as unknown as MediaStreamTrack]), profile: low }],
      ["relay", { kind: "screen", stream: new MediaStream([remoteSource as unknown as MediaStreamTrack]), profile: low }],
    ]));
    const localTransceiver = add.mock.results[0]!.value;
    const localClone = clones[0]!;
    const remoteClone = clones[1]!;

    // Simulate an unnegotiated sender (0 encodings) during configureVideo, then renegotiation finishing.
    const realGetParameters = localTransceiver.sender.getParameters.bind(localTransceiver.sender);
    localTransceiver.sender.getParameters = () => ({ ...realGetParameters(), encodings: [] });
    await transport.configureVideo("local", high);
    expect(localClone.applyConstraints).not.toHaveBeenCalled();

    localTransceiver.sender.getParameters = realGetParameters;
    await transport.configureVideo("relay", high);
    expect(remoteClone.applyConstraints).not.toHaveBeenCalled();

    // Direct projection update (e.g. late stabilization / setOutgoing) applies the missed capture ceiling to the local clone.
    transport.setOutgoing(new Map([
      ["local", { kind: "screen", stream: new MediaStream([localSource as unknown as MediaStreamTrack]), profile: { ...high, maxFramerate: 45 } }],
      ["relay", { kind: "screen", stream: new MediaStream([remoteSource as unknown as MediaStreamTrack]), profile: high }],
    ]));
    await vi.waitFor(() => expect(localClone.applyConstraints).toHaveBeenCalledExactlyOnceWith({
      width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 45, max: 45 },
    }));
    expect(remoteClone.applyConstraints).not.toHaveBeenCalled();
  } finally {
    transport.close();
  }
});
