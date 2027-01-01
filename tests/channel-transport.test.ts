import { getEventListeners } from "node:events";
import * as browserDiagnostics from "../src/client/lib/debug";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { ChannelMedia } from "../src/client/channel/media";
import type { ChannelSignal, ChannelSnapshot, PictureSignal } from "../src/client/channel/protocol";
import { ChannelTransport, configuredScreenCopyCost } from "../src/client/channel/transport";
import * as encodingOutput from "../src/client/media/browser-encoding-output";
import { BrowserEncodingPool } from "../src/client/media/browser-encoding-pool";
import { BrowserEncodingProducer } from "../src/client/media/browser-encoding-producer";
import { QUALITY_PROFILES, type VideoSenderProfile } from "../src/client/media/quality";
import { automaticVideoCodecPreference, manualVideoCodecPreference, type BrowserVideoCodecPreference } from "../src/client/webrtc/video-codec";
import { preferredVideoCodecForTrack } from "../src/client/webrtc/video-codec-preflight";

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
  const add = vi.fn((media: MediaStreamTrack | "video" | "audio", init: RTCRtpTransceiverInit) => {
    let parameters: Omit<RTCRtpSendParameters, "codecs" | "headerExtensions" | "rtcp" | "transactionId"> = { encodings: init.sendEncodings ?? [] };
    const transceiver = {
      sender: { track: typeof media === "string" ? null : media, setStreams() {}, async replaceTrack(next: MediaStreamTrack) { this.track = next; }, stream: init.streams?.[0],
        createEncodedStreams: vi.fn(() => ({ readable: new ReadableStream(), writable: new WritableStream() })),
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

test.each(["confirmed", "initial", "sendrecv", "ended", "different MID", "inactive", "unknown PT", "ignored glare"])(
  "a reverse offer preserves the live screen sender's negotiated payloads (%s)", async scenario => {
    const { transport, send, failed } = setup(true, { polite: false });
    const pc = transport.pc;
    const audio = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:1\r\na=sendonly\r\na=rtpmap:111 opus/48000/2\r\n";
    const video = (expanded: boolean) => [
      "v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1",
      "m=video 9 UDP/TLS/RTP/SAVPF " + (expanded ? "96 97 " : "") + "102 103 116",
      "a=mid:0", "a=recvonly", "a=rtcp-mux", "a=rtcp-fb:* transport-cc",
      ...(expanded ? ["a=rtpmap:96 VP8/90000", "a=rtcp-fb:96 nack", "a=rtpmap:97 rtx/90000", "a=fmtp:97 apt=96"] : []),
      "a=rtpmap:102 H264/90000", "a=fmtp:102 packetization-mode=1;profile-level-id=42e01f", "a=rtcp-fb:102 nack pli",
      "a=rtpmap:103 rtx/90000", "a=fmtp:103 apt=102", "a=rtpmap:116 red/90000", "a=ssrc:1234 cname:screen", "",
    ].join("\r\n");
    const apply = vi.spyOn(pc, "setRemoteDescription");
    try {
      transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([track("video")]) }]]));
      if (scenario !== "initial") {
        const single = video(false).replace("a=group:BUNDLE 0 1", "a=group:BUNDLE 0");
        vi.spyOn(pc as { createOffer(): Promise<RTCSessionDescriptionInit> }, "createOffer")
          .mockResolvedValueOnce({ type: "offer", sdp: single.replace("a=recvonly", "a=sendonly") });
        pc.onnegotiationneeded?.(new Event("negotiationneeded"));
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        const answer = { type: "answer" as const, sdp: single };
        transport.signal({ exchangeId: send.mock.calls[0][0].exchangeId, description: answer });
        await vi.waitFor(() => expect(apply).toHaveBeenCalledWith(answer));
        Object.assign(pc, { currentRemoteDescription: answer, remoteDescription: answer, currentLocalDescription: pc.localDescription });
        const [sender] = pc.getTransceivers();
        expect(sender.mid).toBe("0");
        const parameters = sender.sender.getParameters();
        sender.sender.getParameters = () => ({ ...parameters, codecs: [
          { payloadType: 102, mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f" },
          { payloadType: 103, mimeType: "video/rtx", clockRate: 90000, sdpFmtpLine: "apt=102" },
          { payloadType: 116, mimeType: "video/red", clockRate: 90000 },
        ] });
        if (scenario === "inactive") Object.assign(sender, { currentDirection: "inactive" });
        if (scenario === "ended") Object.assign(sender.sender.track!, { readyState: "ended" });
        if (scenario === "sendrecv") Object.assign(sender, { direction: "sendrecv", currentDirection: "sendrecv" });
        if (scenario === "different MID") Object.assign(sender, { mid: "other" });
        if (scenario === "ignored glare") Object.assign(pc, { signalingState: "have-local-offer" });
        send.mockClear();
        apply.mockClear();
      }
      const sdp = scenario === "unknown PT" ? video(true).replaceAll("102", "120") + audio : video(true) + audio;
      const offer = { exchangeId: "reverse", description: { type: "offer" as const, sdp }, tracks: [] };
      transport.signal(offer);
      if (scenario === "ignored glare") {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(apply).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        return;
      }
      await vi.waitFor(() => expect(send.mock.calls[0]?.[0].description.type).toBe("answer"));
      expect(apply).toHaveBeenCalledWith({ type: "offer", sdp: scenario === "confirmed" ? video(false) + audio : sdp });
      expect(offer.description.sdp).toBe(sdp);
      transport.signal(offer);
      await vi.waitFor(() => expect(send.mock.calls.filter(([s]) => s.exchangeId === "reverse")).toHaveLength(2));
      expect(apply).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
    } finally { transport.close(); }
  },
);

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

test.each([false, true])("retains the stopped video counter with audio still live (new flow: %s)", async addFlow => {
  const recordReceiver = vi.fn();
  const history = { recordReceiver, retainReceiverStats: vi.fn() };
  const { transport, send, failed } = setup(false, {
    identity: { sessionId: "session", pairId: "shared", peerId: "peer" }, receiverHistory: () => history,
  });
  const pc = transport.pc;
  const video = Object.assign(track("video"), { id: "picture" });
  const audio = Object.assign(track("audio"), { id: "sound" });
  const stream = new MediaStream([video, audio]);
  const offer = (exchangeId: string, port: number, bundleOnly = false) => transport.signal({
    exchangeId, tracks: [{ flowId: "screen", streamId: stream.id },
      ...(!port && !bundleOnly && addFlow ? [{ flowId: "next", streamId: "other" }] : [])],
    description: { type: "offer", sdp: [
      "v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:0", "a=sendonly",
      `m=video ${port} UDP/TLS/RTP/SAVPF 96`, "a=mid:1", bundleOnly ? "a=bundle-only" : port ? "a=sendonly" : "a=inactive", "",
    ].join("\r\n") },
  });
  // Even a final report containing both rows cannot restore a discarded binding.
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  pc.getStats = vi.fn(async () => {
    if (!addFlow) await pending;
    return new Map([video, audio].map(t => [t.id, {
      type: "inbound-rtp", kind: t.kind, trackIdentifier: t.id, bytesReceived: 637, packetsReceived: 8,
      framesDecoded: t === video ? 0 : undefined,
    }])) as RTCStatsReport;
  });
  try {
    offer("initial", 9);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    pc.ontrack?.({ streams: [stream] } as unknown as RTCTrackEvent);
    vi.spyOn(pc, "getTransceivers").mockReturnValue([audio, video].map((track, i) =>
      ({ mid: String(i), receiver: { track } })) as RTCRtpTransceiver[]);
    offer("bundled", 0, true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(history.retainReceiverStats).not.toHaveBeenCalled();
    expect(stream.getTracks()).toContain(video);
    expect(pc.getStats).not.toHaveBeenCalled();
    offer("stop-video", 0);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    release();
    expect(pc.getStats).toHaveBeenCalledOnce();
    expect(history.retainReceiverStats).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
    expect(stream.getTracks()).toEqual([audio]);
    expect(transport.hasRemoteStream("screen", stream)).toBe(true);
    transport.close();
    await Promise.all(history.retainReceiverStats.mock.calls.map(([reading]) => reading));
    expect(recordReceiver.mock.calls.map(([, , observation]) => observation.kind).sort()).toEqual(["audio", "video"]);
    expect(recordReceiver).toHaveBeenCalledWith("shared", "screen", {
      stage: "inbound_stats", kind: "video", bytesReceived: 637, packetsReceived: 8, framesDecoded: 0,
    });
  } finally { transport.close(); }
});

// A refused offer names the senders it carried and no others. The screen goes on with what it had while its
// picture is live, and fails as a whole, releasing every sender once, when no picture is left.
test.each([["no picture", false], ["a live picture and its sound", true]] as const)("a refused offer leaves a screen that had %s", async (_, establishedPicture) => {
  const { send, failed, outgoingFailed, warning, transport } = setup();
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
    const established = transport.pc.getSenders().filter(sender => sender.track);
    const tracks = established.map(sender => sender.track);

    const addition = establishedPicture ? track("audio") : picture;
    source.addTrack(addition);
    transport.setOutgoing(outputs);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("webrtc", "local-offer-failed", expect.any(DOMException), expect.objectContaining({ flows: ["screen"] })));

    expect(transport.pc.getSenders().filter(sender => sender.track)).toEqual(establishedPicture ? established : []);
    expect(established.map(sender => sender.track)).toEqual(establishedPicture ? tracks : [null]);
    expect(outgoingFailed.mock.calls).toEqual(establishedPicture ? [] : [["screen"]]);
    expect(failed).not.toHaveBeenCalled();
    for (const sourceTrack of source.getTracks()) expect(sourceTrack.stop).not.toHaveBeenCalled();
    expect(transport.setOutgoing(new Map())).toBe(establishedPicture);
  } finally { transport.close(); }
});

test("refreshing two screens after a refused sound addition keeps the original tracks without retrying", async () => {
  const { add, send, outgoingFailed, warning, transport } = setup();
  const first = new MediaStream([track("video"), track("audio")]);
  const second = new MediaStream([track("video")]);
  const outputs = new Map([
    ["first", { kind: "screen" as const, stream: first }],
    ["second", { kind: "screen" as const, stream: second }],
  ]);
  try {
    transport.setOutgoing(outputs);
    transport.signal({ exchangeId: "established", description: { type: "offer", sdp: "offer" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ exchangeId: "established" })));
    const established = transport.pc.getSenders().map(sender => sender.track);
    second.addTrack(track("audio"));
    transport.setOutgoing(outputs);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("webrtc", "local-offer-failed", expect.any(DOMException),
      expect.objectContaining({ flows: ["second"] })));
    transport.setOutgoing(outputs);
    expect(add).toHaveBeenCalledTimes(4);
    const live = transport.pc.getSenders().flatMap(sender => sender.track ?? []);
    expect(live).toHaveLength(3);
    established.forEach((track, index) => expect(live[index]).toBe(track));
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a refused companion attach preserves the picture", () => {
  const { add, transport, outgoingFailed, warning } = setup();
  const picture = track("video"), rejected = track("audio");
  const source = new MediaStream([picture]);
  const outputs = new Map([["screen", { kind: "screen" as const, stream: source }]]);
  try {
    transport.setOutgoing(outputs);
    source.addTrack(rejected);
    const refusal = new Error("attach refused");
    add.mockImplementationOnce(() => { throw refusal; });
    transport.setOutgoing(outputs);
    expect(warning).toHaveBeenCalledWith("webrtc", "sender-attach-failed", refusal,
      expect.objectContaining({ flowId: "screen", kind: "audio" }));
    const { sender, stop } = add.mock.results[0].value;
    expect(sender.track.kind).toBe("video");
    expect(stop).not.toHaveBeenCalled();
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
    expect(add.mock.results[1].value.setCodecPreferences).toHaveBeenCalledWith([h264]);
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
    publish();
    const [picture] = add.mock.results.map(result => result.value);
    if (!confirmedFirst) picture.currentDirection = "inactive";
    answer(await offer());
    if (confirmedFirst) {
      // The answer is applied, and confirms the picture, before its receiver mutes it.
      expect(await transport.configureVideoCodec("screen", "h264")).toEqual(["applied"]);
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

test.each([["h264", h264], ["vp8", vp8], ["av1", av1], ["h265", h265]] as const)(
  "a manual %s offer cannot start on another family", async (family, codec) => {
    const repair = { mimeType: "video/rtx", clockRate: 90000 };
    const { add, publish, transport, offer, answer } = sharedScreen([vp8, h264, av1, h265, repair], undefined, true);
    try {
      publish(manualVideoCodecPreference(family));
      const signal = await offer();
      expect(add.mock.calls[0]).toEqual(["audio", { direction: "inactive" }]);
      const picture = add.mock.results[1].value;
      expect(picture.setCodecPreferences).toHaveBeenCalledExactlyOnceWith([codec, repair]);
      expect(signal.tracks).toHaveLength(1);
      expect(signal.picture).toBeUndefined();
      answer(signal);
      expect(await transport.configureVideoCodec("screen", family)).toEqual(["applied"]);
      expect(await transport.configureVideoCodec("screen", family === "vp8" ? "h264" : "vp8")).toEqual(["refused"]);
      expect(picture.stop).not.toHaveBeenCalled();
    } finally { transport.close(); }
  });

test.each(["local", "stopped", "empty codecs", "other family"] as const)("manual video refused by %s stays off the failure route", async reason => {
  const outgoingUnsupported = vi.fn();
  const { add, transport, send, failed, outgoingFailed } = setup(true, { outgoingUnsupported });
  knows(vp8, h264, av1);
  // Screen sound can be attached first. It retires with the rejected video
  // and therefore cannot be the pair's only remaining BUNDLE section.
  const stream = new MediaStream([track("audio"), track("video")]);
  const publish = (codec: BrowserVideoCodecPreference) => transport.setOutgoing(new Map([["screen", {
    kind: "screen", stream, codec,
  }]]));
  try {
    if (reason === "local") knows(vp8);
    publish(manualVideoCodecPreference("av1"));
    expect(add.mock.calls[0]).toEqual(["audio", { direction: "inactive" }]);
    if (reason !== "local") {
      transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      const picture = add.mock.results[2].value;
      if (reason === "stopped") {
        picture.stop();
        picture.mid = null;
        Object.defineProperty(picture, "direction", {
          get: () => "stopped", set: () => { throw new DOMException("The transceiver is stopped", "InvalidStateError"); },
        });
      } else {
        // Only the negotiated sender changes. Local capabilities still advertise AV1.
        const parameters = picture.sender.getParameters();
        vi.spyOn(picture.sender, "getParameters").mockReturnValue({
          ...parameters, codecs: reason === "empty codecs" ? [] : [vp8],
        });
      }
      transport.signal({ exchangeId: send.mock.calls[0][0].exchangeId, description: { type: "answer", sdp: "answer" } });
    }
    await vi.waitFor(() => expect(outgoingUnsupported.mock.calls).toEqual(
      reason === "stopped" || reason === "empty codecs" ? [["screen"]] : [["screen", "av1"]]));
    const sound = add.mock.results[1].value;
    expect(sound.sender.track).toBe(stream.getAudioTracks()[0]);
    expect(sound.stop).not.toHaveBeenCalled();
    const before = add.mock.calls.length;
    publish(manualVideoCodecPreference("av1"));
    expect(add).toHaveBeenCalledTimes(before);
    expect(outgoingUnsupported).toHaveBeenCalledOnce();
    transport.resync();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ resync: true }));
    expect(outgoingUnsupported.mock.calls[1]).toEqual(outgoingUnsupported.mock.calls[0]);
    expect(await transport.configureVideoCodec("screen", "av1")).toEqual(["refused"]);
    expect(await transport.configureVideoCodec("screen", "vp8", false, false)).toEqual([]);
    publish(automaticVideoCodecPreference("vp8"));
    expect(await transport.configureVideoCodec("screen", "vp8")).toEqual(["applied"]);
    expect(add).toHaveBeenCalledTimes(before + 1);
    expect(add.mock.results.at(-1)!.value.sender.stream).toBe(sound.sender.stream);
    expect(sound.stop).not.toHaveBeenCalled();
    expect(outgoingFailed).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(stream.getVideoTracks()[0].stop).not.toHaveBeenCalled();
    Object.defineProperty(transport.pc, "connectionState", { value: "failed" });
    transport.pc.onconnectionstatechange?.(new Event("connectionstatechange"));
    expect(failed).toHaveBeenCalledOnce();
  } finally { transport.close(); }
});

test("a locally refused video still lets its sound join, change and retire independently", async () => {
  const outgoingUnsupported = vi.fn();
  const { add, transport, outgoingFailed } = setup(true, { outgoingUnsupported });
  knows(vp8);
  const video = track("video"), sound = track("audio"), replacement = track("audio");
  const publish = (audio?: MediaStreamTrack) => transport.setOutgoing(new Map([["screen", {
    kind: "screen", stream: new MediaStream(audio ? [video, audio] : [video]), codec: manualVideoCodecPreference("av1"),
  }]]));
  try {
    publish(sound);
    const sender = add.mock.results.at(-1)!.value.sender;
    expect(sender.track).toBe(sound);
    publish(replacement);
    await vi.waitFor(() => expect(sender.track).toBe(replacement));
    publish();
    expect(sender.track).toBeNull();
    publish(sound);
    const late = add.mock.results.at(-1)!.value.sender;
    expect(late.track).toBe(sound);
    transport.setOutgoing(new Map());
    expect(late.track).toBeNull();
    expect(outgoingUnsupported).toHaveBeenCalledExactlyOnceWith("screen", "av1");
    expect(outgoingFailed).not.toHaveBeenCalled();
    for (const source of [video, sound, replacement]) expect(source.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("withdrawal during audio replacement releases only the sender's video clones", async () => {
  const { send, transport } = setup(true);
  const first = new MediaStream([track("video"), track("audio")]);
  const next = new MediaStream([track("video"), track("audio")]);
  const publish = (stream: MediaStream) => transport.setOutgoing(new Map([["screen", { kind: "screen", stream }]]));
  try {
    publish(first);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const [video, audio] = transport.pc.getSenders();
    const previous = video.track!;
    const clone = vi.spyOn(next.getVideoTracks()[0], "clone");
    const replace = audio.replaceTrack.bind(audio);
    vi.spyOn(audio, "replaceTrack").mockImplementation(async source => {
      await replace(source);
      // The sender exposes the new track before the awaiting binding commits it.
      transport.setOutgoing(new Map());
    });
    publish(next);
    await vi.waitFor(() => expect(audio.track).toBeNull());
    expect(previous.stop).toHaveBeenCalledOnce();
    expect(clone.mock.results[0].value.stop).toHaveBeenCalledOnce();
    for (const source of [...first.getTracks(), ...next.getTracks()]) expect(source.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a late rejection of a replaced manual offer cannot retire the same flow's new sender", async () => {
  const outgoingUnsupported = vi.fn();
  const { add, transport, send, outgoingFailed } = setup(true, { outgoingUnsupported });
  knows(vp8, av1);
  const stream = new MediaStream([track("video")]);
  const publish = (family: "vp8" | "av1") => transport.setOutgoing(new Map([["screen", {
    kind: "screen", stream, codec: manualVideoCodecPreference(family),
  }]]));
  try {
    publish("av1");
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    publish("vp8");
    const [, old, current] = add.mock.results.map(result => result.value);
    expect(old.stop).toHaveBeenCalledOnce();
    transport.signal({ exchangeId: send.mock.calls[0][0].exchangeId, description: { type: "answer", sdp: "answer" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(current.setCodecPreferences).toHaveBeenCalledExactlyOnceWith([vp8]);
    expect(current.stop).not.toHaveBeenCalled();
    expect(outgoingUnsupported).not.toHaveBeenCalled();
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a live manual edit uses the negotiated sender and leaves it intact on refusal", async () => {
  const { add, transport, publish, offer, answer, outgoingFailed } = sharedScreen();
  try {
    publish(automaticVideoCodecPreference("h264"));
    answer(await offer());
    expect(await transport.configureVideoCodec("screen", "av1", false, true)).toEqual(["applied"]);
    const picture = add.mock.results[0].value;
    // The old Auto preference stays published until every sender accepts the edit.
    knows(vp8, av1);
    expect(await transport.configureVideoCodec("screen", "h264", false, true)).toEqual(["not-negotiated"]);
    expect(picture.sender.getParameters().encodings[0].codec).toEqual(av1);
    publish(manualVideoCodecPreference("av1"));
    expect(await transport.configureVideoCodec("screen", "h264", true, false)).toEqual(["applied"]);
    expect(picture.sender.getParameters().encodings[0].codec).toEqual(vp8);
    expect(picture.stop).not.toHaveBeenCalled();
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test.each([
  ["manual HEVC", manualVideoCodecPreference("h265"), false, [h265], false],
  ["locked relay HEVC", manualVideoCodecPreference("h265"), true, [h265], false],
  ["locked relay H264", manualVideoCodecPreference("h264"), true, [h264], true],
  ["legacy H264 only", manualVideoCodecPreference("h264"), true, [{ mimeType: "video/H264", clockRate: 90000 }], false],
  ["relay with VP8 fallback", automaticVideoCodecPreference("h264"), true, [h264, vp8], true],
] as const)("%s claims encoded streams only for a possible pool format", (_, codec, fixedVideoCodec, formats, pooled) => {
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({}), captureStream: () => ({ getVideoTracks: () => [track("video")] }) }) });
  const create = vi.fn(() => null);
  const { add, transport, source, profile, outgoingFailed } = sharedScreen([...formats],
    { create, dispose() {} } as unknown as BrowserEncodingPool);
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: source, profile: profile(), codec, fixedVideoCodec }]]));
    const picture = add.mock.results.find(result => result.value.receiver.track.kind === "video")!.value;
    expect(picture.setCodecPreferences).toHaveBeenCalledWith(formats);
    expect(picture.sender.getParameters().encodings[0].codec).toBeUndefined();
    expect(picture.sender.track?.kind).toBe("video");
    expect(picture.sender.createEncodedStreams).toHaveBeenCalledTimes(pooled ? 1 : 0);
    expect(create).toHaveBeenCalledTimes(pooled ? 1 : 0);
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a refused relay retries a changed lock even before its previous refusal reaches the room", () => {
  const { transport, outgoingFailed } = setup(true);
  knows(vp8);
  const stream = new MediaStream([track("video"), track("audio")]);
  const relay = (codec: BrowserVideoCodecPreference) => transport.setOutgoing(new Map([["screen", {
    kind: "screen", stream, codec, fixedVideoCodec: true,
  }]]));
  try {
    relay(manualVideoCodecPreference("av1"));
    relay(manualVideoCodecPreference("av1"));
    expect(outgoingFailed).toHaveBeenCalledExactlyOnceWith("screen", "capacity_unavailable");
    relay(automaticVideoCodecPreference("vp8"));
    const live = transport.pc.getSenders().flatMap(sender => sender.track?.kind ?? []);
    expect(live.sort()).toEqual(["audio", "video"]);
    expect(outgoingFailed).toHaveBeenCalledOnce();
  } finally { transport.close(); }
});

test("an Auto relay probe retains only the negotiated picture even if its companion was refused", async () => {
  const { add, transport, send, outgoingFailed } = setup();
  knows(vp8, h264, av1);
  const codec = manualVideoCodecPreference("av1");
  const picture = track("video");
  const stream = new MediaStream([picture]);
  const relay = new Map([["screen", { kind: "screen" as const, stream, codec, fixedVideoCodec: true }]]);
  try {
    transport.setOutgoing(relay);
    expect(transport.negotiatedRelayCodec("screen", stream)).toBeUndefined();
    transport.signal({ exchangeId: "live", description: { type: "offer", sdp: "offer" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ exchangeId: "live" })));
    expect(transport.negotiatedRelayCodec("screen", stream)).toEqual(codec);
    expect(transport.negotiatedRelayCodec("new", stream)).toBeUndefined();
    expect(transport.negotiatedRelayCodec("screen", new MediaStream([track("video")]))).toBeUndefined();
    stream.addTrack(track("audio"));
    add.mockImplementationOnce(() => { throw new Error("audio refused"); });
    transport.setOutgoing(relay);
    expect(transport.negotiatedRelayCodec("screen", stream)).toEqual(codec);
    expect(outgoingFailed).not.toHaveBeenCalled();
    Object.assign(transport.pc, { connectionState: "disconnected" });
    expect(transport.negotiatedRelayCodec("screen", stream)).toBeUndefined();
    Object.assign(transport.pc, { connectionState: "connected" });
    transport.setOutgoing(new Map());
    expect(transport.negotiatedRelayCodec("screen", stream)).toBeUndefined();
  } finally { transport.close(); }
});

test.each(["same source", "new source", "attach failure"])("a fixed relay changing AV1 to Auto (%s)", async scenario => {
  const { add, transport, send, outgoingFailed } = setup(true);
  const remote = vi.spyOn(transport.pc, "setRemoteDescription");
  knows(vp8, h264, av1);
  const audio = track("audio"), video = track("video"), original = new MediaStream([video, audio]);
  const relay = (stream: MediaStream, codec: BrowserVideoCodecPreference) => transport.setOutgoing(new Map([["screen", {
    kind: "screen", stream, codec, fixedVideoCodec: true,
  }]]));
  const answer = async (count: number) => {
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count));
    transport.signal({ exchangeId: send.mock.lastCall![0].exchangeId, description: { type: "answer", sdp: "answer" } });
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(count));
  };
  try {
    relay(original, manualVideoCodecPreference("av1"));
    await answer(1);
    const sound = add.mock.results.find(result => result.value.sender.track === audio)!.value;
    const picture = add.mock.results.find(result => result.value.sender.track?.kind === "video")!.value;
    const stream = scenario === "new source" ? new MediaStream([track("video"), track("audio")]) : original;
    if (scenario === "attach failure") knows(av1);
    relay(stream, automaticVideoCodecPreference("h264"));
    expect(picture.stop).toHaveBeenCalledOnce();
    if (scenario === "attach failure") {
      expect(outgoingFailed).toHaveBeenCalledExactlyOnceWith("screen");
      expect(sound.stop).toHaveBeenCalledOnce();
    } else {
      await answer(2);
      if (scenario === "same source") {
        expect(sound.stop).not.toHaveBeenCalled();
        expect(sound.sender.track).toBe(audio);
        expect(add.mock.results.at(-1)!.value.sender.stream).toBe(sound.sender.stream);
      } else expect(sound.stop).toHaveBeenCalledOnce();
      expect(outgoingFailed).not.toHaveBeenCalled();
      transport.setOutgoing(new Map());
      expect(sound.stop).toHaveBeenCalledOnce();
    }
    expect(audio.stop).not.toHaveBeenCalled();
    expect(video.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("a fixed relay follows a new manual lock and returns to Auto after confirmed answers", async () => {
  const { add, transport, send, outgoingFailed } = setup(true);
  const remote = vi.spyOn(transport.pc, "setRemoteDescription");
  knows(vp8, h264, av1);
  const stream = new MediaStream([track("video")]);
  const relay = (codec: BrowserVideoCodecPreference) => transport.setOutgoing(new Map([["screen", {
    kind: "screen", stream, codec, fixedVideoCodec: true,
  }]]));
  try {
    for (const [index, codec] of [automaticVideoCodecPreference("vp8"), manualVideoCodecPreference("av1"),
      manualVideoCodecPreference("vp8"), automaticVideoCodecPreference("vp8")].entries()) {
      relay(codec);
      const picture = add.mock.results[index].value;
      expect(picture.setCodecPreferences).toHaveBeenCalledWith([codec.primary === "av1" ? av1 : vp8]);
      if (index) expect(add.mock.results[index - 1].value.stop).toHaveBeenCalledOnce();
      transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(index + 1));
      transport.signal({ exchangeId: send.mock.lastCall![0].exchangeId, description: { type: "answer", sdp: "answer" } });
      await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(index + 1));
      relay(codec);
      expect(add).toHaveBeenCalledTimes(index + 1);
    }
    expect(outgoingFailed).not.toHaveBeenCalled();
    expect(stream.getVideoTracks()[0].stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test.each(["unanswered", "video refused", "relock via waiting", "relock during write", "withdraw", "relock", "replace", "superseded answer", "accepted"] as const)(
  "relay Auto queue: %s", async scenario => {
    const { transport, source, offer, answer, send, add, failed, outgoingFailed } = sharedScreen();
    onTestFinished(() => { transport.close(); });
    const remote = vi.spyOn(transport.pc, "setRemoteDescription");
    const relay = (codec: BrowserVideoCodecPreference, stream = source) =>
      transport.setOutgoing(new Map([["screen", { kind: "screen", fixedVideoCodec: true, stream, codec }]]));
    const av = manualVideoCodecPreference("av1"), target = automaticVideoCodecPreference("vp8");
    relay(av);
    const first = await offer();
    const picture = add.mock.results[1].value;
    const read = picture.sender.getParameters.bind(picture.sender);
    let negotiated = [av1];
    picture.sender.getParameters = () => ({ ...read(), codecs: negotiated });
    const selected = () => picture.sender.getParameters().encodings[0].codec?.mimeType;
    answer(first);
    await vi.waitFor(() => expect(transport.negotiatedRelayCodec("screen", source)).toEqual(av));
    const decision = new AbortController();
    const deadline = new AbortController();
    if (scenario === "unanswered") vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const refresh = vi.fn((): void => { follow(); });
    const follow = () => relay(transport.followRelayAuto("screen", source, target, decision.signal, refresh));
    follow();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const pending = send.mock.lastCall![0];
    follow();
    expect(selected()).toBe(av1.mimeType);
    expect(picture.stop).not.toHaveBeenCalled();
    if (scenario === "withdraw") transport.setOutgoing(new Map());
    if (scenario === "relock" || scenario === "replace") {
      decision.abort();
      if (scenario === "relock") relay(manualVideoCodecPreference("h264"));
      else relay(target, new MediaStream([track("video"), track("audio")]));
    }
    const count = add.mock.calls.length;
    negotiated = [av1, vp8];
    if (scenario === "unanswered" || scenario === "video refused") {
      const sound = add.mock.results[2].value;
      const audio = sound.sender.track;
      if (scenario === "unanswered") {
        deadline.abort();
        await new Promise(resolve => setTimeout(resolve, 0));
        follow();
        transport.resync();
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4));
        expect(send.mock.calls.slice(2).map(([payload]) => payload)).toEqual([{ resync: true }, pending]);
        expect.soft(picture.stop).not.toHaveBeenCalled();
        expect.soft(picture.sender.track?.readyState).toBe("live");
        expect.soft(selected()).toBe(av1.mimeType);
      } else {
        // The answer rejects only the old video section. The audio section keeps sending.
        remote.mockImplementationOnce(async () => { picture.stop(); });
      }
      answer(pending);
      await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(2));
      expect.soft(sound.stop).not.toHaveBeenCalled();
      expect.soft(sound.sender.track).toBe(audio);
      expect.soft(outgoingFailed).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        const live = add.mock.results.find(result => result.value.sender.track?.kind === "video")?.value;
        expect(live).toBeDefined();
        if (live === picture) expect(selected()).toBe(vp8.mimeType);
        else expect(live?.setCodecPreferences).toHaveBeenLastCalledWith([vp8]);
      });
      return;
    }
    if (scenario === "superseded answer") {
      answer(first);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(remote).toHaveBeenCalledOnce();
      expect(selected()).toBe(av1.mimeType);
      expect(refresh).not.toHaveBeenCalled();
    }
    if (scenario === "relock during write" || scenario === "relock via waiting") {
      let release!: () => void;
      const sender = picture.sender as RTCRtpSender;
      const write = sender.setParameters.bind(sender);
      vi.spyOn(sender, "setParameters").mockImplementation(async params => {
        if ((params.encodings[0] as RTCRtpEncodingParameters & { codec?: RTCRtpCodec }).codec?.mimeType === vp8.mimeType)
          await new Promise<void>(resolve => { release = resolve; });
        await write(params);
      });
      answer(pending);
      await vi.waitFor(() => expect(release).toBeDefined());
      decision.abort();
      if (scenario === "relock via waiting") transport.setOutgoing(new Map([["screen", { kind: "screen", fixedVideoCodec: true, stream: null, codec: target }]]));
      relay(av);
      release();
      await new Promise(resolve => setTimeout(resolve, 0));
      relay(av);
      expect(refresh).not.toHaveBeenCalled();
      if (!picture.stop.mock.calls.length) expect(selected()).toBe(av1.mimeType);
      return;
    }
    answer(pending);
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(2));
    if (scenario === "accepted" || scenario === "superseded answer") {
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      expect(selected()).toBe(vp8.mimeType);
      expect(picture.stop).not.toHaveBeenCalled();
    } else {
      expect(refresh).not.toHaveBeenCalled();
      expect(picture.stop).toHaveBeenCalledOnce();
      expect(selected()).toBe(av1.mimeType);
    }
    expect(add).toHaveBeenCalledTimes(count);
    expect(failed).not.toHaveBeenCalled();
    expect(outgoingFailed).not.toHaveBeenCalled();
  });

async function confirmedAv1Screen() {
  const screen = sharedScreen([vp8, av1, h264]);
  const { transport, send, add, publish, offer, answer } = screen;
  onTestFinished(() => { transport.close(); });
  publish(manualVideoCodecPreference("av1"));
  const first = await offer();
  const video = add.mock.results[1].value, sound = add.mock.results[2].value;
  const originalTrack = video.sender.track;
  const read = video.sender.getParameters.bind(video.sender);
  let formats = [av1];
  video.sender.getParameters = () => ({ ...read(), codecs: formats });
  const selected = () => video.sender.getParameters().encodings[0].codec?.mimeType;
  const remote = vi.spyOn(transport.pc, "setRemoteDescription");
  answer(first);
  await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());

  const configure = (signal?: AbortSignal) => transport.configureVideoCodec("screen", "h264", true, false, signal);
  const nextOffer = async (count: number) => {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count));
    const next = send.mock.lastCall![0];
    expect(next.tracks).toEqual(first.tracks);
    expect(next.exchangeId).not.toBe(first.exchangeId);
    expect(selected()).toBe(av1.mimeType);
    expect(video.setCodecPreferences).toHaveBeenLastCalledWith([av1, h264, vp8]);
    return next;
  };
  function confirm(next: ChannelSignal, ...codecs: RTCRtpCodec[]) {
    formats = [av1, ...codecs];
    answer(next);
  }
  function expectOriginalTracks() {
    expect(add).toHaveBeenCalledTimes(3);
    expect(video.sender.track).toBe(originalTrack);
    expect(video.stop).not.toHaveBeenCalled();
    expect(sound.stop).not.toHaveBeenCalled();
    expect(screen.failed).not.toHaveBeenCalled();
    expect(screen.outgoingFailed).not.toHaveBeenCalled();
  }
  return { transport, send, video, selected, first, remote, configure, nextOffer, confirm, expectOriginalTracks };
}

test.each([
  [h264.mimeType, [vp8, h264]],
  [vp8.mimeType, [vp8]],
] as const)("a confirmed AV1 sender can roll back from %s in the same section", async (target, codecs) => {
  const screen = await confirmedAv1Screen();
  const edit = screen.configure();
  screen.confirm(await screen.nextOffer(2), ...codecs);
  expect(await edit).toEqual(["applied"]);
  expect(screen.selected()).toBe(target);
  // If publication fails, the same sender can return to AV1 without another offer.
  expect(await screen.transport.configureVideoCodec("screen", "av1", false, true)).toEqual(["applied"]);
  expect(screen.send).toHaveBeenCalledTimes(2);
  expect(screen.selected()).toBe(av1.mimeType);
  screen.expectOriginalTracks();
});

test.each(["AV1 only", "glare", "offer failed"] as const)(
  "an unsuccessful Auto edit keeps the confirmed AV1 sender (%s)", async outcome => {
    const screen = await confirmedAv1Screen();
    const { pc } = screen.transport;
    if (outcome === "offer failed") vi.spyOn(pc, "createOffer").mockRejectedValueOnce(new Error("busy"));
    const edit = screen.configure();
    if (outcome === "offer failed") {
      expect(await edit).toEqual(["refused"]);
      expect(screen.video.setCodecPreferences).toHaveBeenLastCalledWith([av1]);
    } else {
      const next = await screen.nextOffer(2);
      if (outcome === "glare") {
        Object.assign(pc, { signalingState: "have-local-offer" });
        screen.transport.signal({ exchangeId: "other", description: { type: "offer", sdp: "offer" } });
        expect(await edit).toEqual(["refused"]);
      } else {
        screen.confirm(next);
        expect(await edit).toEqual(["not-negotiated"]);
      }
    }
    expect(screen.selected()).toBe(av1.mimeType);
    screen.expectOriginalTracks();
  });

test.each(["departed", "replaced"])("a late Auto answer cannot edit a %s capture", async outcome => {
  const screen = await confirmedAv1Screen();
  const capture = new AbortController();
  const edit = screen.configure(capture.signal);
  const next = await screen.nextOffer(2);
  if (outcome === "departed") screen.transport.setOutgoing(new Map());
  else capture.abort();
  expect(await edit).toEqual(["unavailable"]);
  screen.confirm(next, h264);
  await vi.waitFor(() => expect(screen.remote).toHaveBeenCalledTimes(2));
  if (outcome === "replaced") {
    expect(screen.selected()).toBe(av1.mimeType);
    screen.expectOriginalTracks();
  }
});

test("a timed-out Auto edit keeps AV1 through resync until the next edit succeeds", async () => {
  const screen = await confirmedAv1Screen();
  const { transport, send, remote, confirm } = screen;
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const edit = screen.configure();
  const pending = await screen.nextOffer(2);
  confirm(screen.first);
  deadline.abort();
  expect(await edit).toEqual(["refused"]);

  // The edit expired, but the connection still owns the unanswered offer.
  transport.resync();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4));
  expect(send.mock.calls.slice(2).map(([payload]) => payload)).toEqual([{ resync: true }, pending]);
  expect(remote).toHaveBeenCalledOnce();
  confirm(pending, h264);
  await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(2));
  expect(screen.selected()).toBe(av1.mimeType);
  screen.expectOriginalTracks();

  const retry = screen.configure();
  const fresh = await screen.nextOffer(5);
  expect(fresh.exchangeId).not.toBe(pending.exchangeId);
  transport.signal({ exchangeId: pending.exchangeId, description: { type: "answer", sdp: "stale" } });
  confirm(fresh, h264);
  expect(await retry).toEqual(["applied"]);
  expect(remote).toHaveBeenCalledTimes(3);
  expect(remote).toHaveBeenLastCalledWith({ type: "answer", sdp: "answer" });
  expect(screen.selected()).toBe(h264.mimeType);
  screen.expectOriginalTracks();
});

test("a locked publisher can keep VP8 for Auto without pretending it negotiated H264", async () => {
  const { add, transport, publish, offer, answer } = sharedScreen();
  const remote = vi.spyOn(transport.pc, "setRemoteDescription");
  try {
    publish(manualVideoCodecPreference("vp8"));
    answer(await offer());
    await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());
    expect(await transport.configureVideoCodec("screen", "h264", true, false)).toEqual(["applied"]);
    publish(automaticVideoCodecPreference("h264"));
    expect(add).toHaveBeenCalledTimes(3);
    expect(add.mock.results[1].value.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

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

/** A screen with its sound, and what drives its pair. A receiver that takes layers is Native. */
function sharedScreen(
  codecs: RTCRtpCodec[] = [vp8, h264, av1],
  videoPool?: BrowserEncodingPool,
  canReceiveVideoLayers = false,
  defaultCodec: BrowserVideoCodecPreference = automaticVideoCodecPreference("h264"),
) {
  const context = setup(true, { videoPool, canReceiveVideoLayers }), { send, transport } = context;
  knows(...codecs);
  const source = new MediaStream([track("video"), track("audio")]);
  source.getVideoTracks()[0].getSettings = () => ({ width: 1280, height: 720, frameRate: 48 });
  const profile = (maxFramerate = 30) => ({ resolution: { width: 1920, height: 1080 }, maxFramerate, maxBitrate: 4_000_000, degradationPreference: "maintain-resolution" as const });
  const publish = (codec = defaultCodec, maxFramerate = 30) => transport.setOutgoing(new Map([["screen", {
    kind: "screen" as const, stream: source, codec, profile: profile(maxFramerate),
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

test.each([
  ["direct viewer", false],
  ["linked Native receiver", true],
] as const)("Auto keeps the compatible floor on %s without shadow AV1 or HEVC trials or supplies", async (_, canReceiveVideoLayers) => {
  const { add, transport, publish, offer, answer } = sharedScreen(
    [vp8, h264, h265, av1], undefined, canReceiveVideoLayers, automaticVideoCodecPreference("h264"),
  );
  try {
    publish(automaticVideoCodecPreference("h264"));
    const initial = await offer();
    expect(initial.picture).toBeUndefined();
    expect(initial.tracks).toHaveLength(1);
    const writes = vi.spyOn(add.mock.results[0].value.sender, "setParameters");
    answer(initial);
    expect(await transport.configureVideoCodec("screen", "h264")).toEqual(["applied"]);
    expect(writes).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[0][1].sendEncodings).toEqual(
      canReceiveVideoLayers
        ? [expect.objectContaining({ codec: h264, rid: "q" }), expect.objectContaining({ codec: h264, rid: "h" })]
        : [expect.objectContaining({ codec: h264 })],
    );
  } finally { transport.close(); }
});

test.each([
  ["VP8 only", [vp8], vp8, false],
  ["VP8 beside AV1", [av1, vp8], vp8, false],
  ["VP8 on both layers", [av1, vp8], vp8, true],
  ["H264 beside AV1 and VP8", [av1, vp8, h264], h264, false],
  ["only AV1", [av1], null, false],
] as const)("Auto pins a compatible codec after the first answer clears the H264 pin (%s)", async (_, negotiated, target, layered) => {
  const { add, transport, publish, offer, answer, outgoingFailed } = sharedScreen([h264, vp8, av1], undefined, layered);
  try {
    publish(automaticVideoCodecPreference("h264"));
    const initial = await offer();
    const video = add.mock.results[0].value;
    expect(video.setCodecPreferences).toHaveBeenCalledWith([h264, vp8, av1]);
    // A browser may clear the encoding preference as it applies the answer.
    knows(...negotiated);
    const sender = video.sender as RTCRtpSender;
    const params = sender.getParameters();
    await sender.setParameters({ ...params, encodings: params.encodings.map(() => ({})) });
    const remote = vi.spyOn(transport.pc, "setRemoteDescription");
    answer(initial);
    await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());
    if (!target) {
      await vi.waitFor(() => expect(outgoingFailed).toHaveBeenCalledWith("screen"));
      return;
    }
    await vi.waitFor(() => expect(sender.getParameters().encodings).toEqual(
      Array(layered ? 2 : 1).fill(expect.objectContaining({ codec: target })),
    ));
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("Auto retires an ambiguous sender if the negotiated VP8 pin is refused", async () => {
  const { add, transport, publish, offer, answer, outgoingFailed } = sharedScreen([h264, vp8, av1]);
  try {
    publish(automaticVideoCodecPreference("h264"));
    const initial = await offer();
    knows(av1, vp8);
    const sender = add.mock.results[0].value.sender as RTCRtpSender;
    vi.spyOn(sender, "setParameters").mockRejectedValueOnce(new Error("refused"));
    answer(initial);
    await vi.waitFor(() => expect(outgoingFailed).toHaveBeenCalledWith("screen"));
  } finally { transport.close(); }
});

test("Auto restricts the offer to the floor when encoding codec selection is unavailable", async () => {
  const { add, transport, publish, offer, answer, outgoingFailed } = sharedScreen([av1, h264, vp8]);
  const make = add.getMockImplementation()!;
  add.mockImplementationOnce((media, init) => make(media, { ...init, sendEncodings: [{}] }));
  try {
    publish(automaticVideoCodecPreference("h264"));
    const initial = await offer();
    const video = add.mock.results[0].value;
    expect(video.setCodecPreferences).toHaveBeenCalledExactlyOnceWith([h264, vp8]);
    knows(vp8);
    answer(initial);
    expect(await transport.configureVideoCodec("screen", "av1", false, true)).toEqual(["refused"]);
    expect(video.sender.track?.kind).toBe("video");
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test.each(["throw", "partial", "setter", "rollback"] as const)(
  "a codec edit compensates only potentially changed senders before admitting a viewer (%s)", async mode => {
    const { add, transport, warning } = setup(true);
    transport.close();
    knows(h264, vp8);
    const media = new ChannelMedia(vi.fn(), vi.fn());
    const video = track("video");
    const profile = QUALITY_PROFILES["1080p30"];
    const publish = vi.fn();
    const update = (...ids: string[]) => media.update("z", {
      channel: { rooms: [] }, subscriptions: [], iceServers: [],
      publications: [{ id: "screen", kind: "screen", audience: [] }],
      pairs: ids.map(id => ({ id, peerId: id, rooms: [], incoming: [], canReceiveVideoLayers: true,
        outgoing: [{ id, publicationId: "screen", selected: true, inputFlowId: null }] })),
    } as unknown as ChannelSnapshot);
    try {
      media.setLocal("screen", new MediaStream([video]), profile, automaticVideoCodecPreference("h264"));
      update("a", "b");
      const [a, b] = add.mock.results.map(result => result.value.sender);
      await vi.waitFor(() => expect(b.getParameters().degradationPreference).toBe("maintain-resolution"));
      const read = b.getParameters.bind(b), write = b.setParameters.bind(b);
      let finishRollback!: () => void;
      const restoring = new Promise<void>(resolve => { finishRollback = resolve; });
      const sibling = vi.spyOn(a, "setParameters");
      const writes = vi.spyOn(b, "setParameters").mockImplementation(async input => {
        const params = input as RTCRtpSendParameters & { encodings: Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }> };
        if (params.encodings[0].codec?.mimeType === "video/VP8") {
          if (mode === "setter") throw new Error("setter refused");
          const applied = structuredClone(params);
          if (mode === "partial") applied.encodings[1].codec = h264;
          await write(applied);
          if (mode !== "partial") vi.spyOn(b, "getParameters").mockImplementationOnce(() => { throw new Error("readback"); });
        } else {
          if (mode === "throw") await restoring;
          if (mode === "rollback") throw new Error("rollback refused");
          await write(params);
        }
      });
      const editing = media.configureLocalCodec("screen", manualVideoCodecPreference("vp8"), publish);
      update("a", "b", "late");
      expect(add).toHaveBeenCalledTimes(2);
      const result = expect(editing).rejects.toThrow("capture_codec_not_negotiated");
      if (mode === "throw") {
        await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
        expect(add).toHaveBeenCalledTimes(2);
        finishRollback();
      }
      await result;
      expect(publish).not.toHaveBeenCalled();
      expect(media.localProfile("screen")).toBe(profile);
      expect(sibling).toHaveBeenCalledTimes(2);
      expect(a.getParameters().encodings).toMatchObject([{ codec: h264 }, { codec: h264 }]);
      expect(add.mock.results[2].value.sender.getParameters().encodings).toMatchObject([{ codec: h264 }, { codec: h264 }]);
      expect(writes).toHaveBeenCalledTimes(mode === "setter" ? 1 : 2);
      if (mode === "rollback") {
        expect(warning).toHaveBeenCalledWith("webrtc", "codec-rollback-failed", expect.any(Error), { publicationId: "screen", flowId: "b" });
        expect(read().encodings[0].codec).toEqual(vp8);
      } else expect(read().encodings).toMatchObject([{ codec: h264 }, { codec: h264 }]);
      expect(video.stop).not.toHaveBeenCalled();
    } finally { media.reset(); }
  });

test("an unchanged low layer does not hide a different H264 profile on the high layer", async () => {
  const { add, transport, publish, offer, answer } = sharedScreen([h264, vp8], undefined, true);
  try {
    publish(automaticVideoCodecPreference("h264"));
    answer(await offer());
    expect(await transport.configureVideoCodec("screen", "h264")).toEqual(["applied"]);
    const sender = add.mock.results[0].value.sender;
    const params = sender.getParameters();
    Object.assign(params.encodings[1], { codec: { ...h264, sdpFmtpLine: "packetization-mode=1;profile-level-id=64001f" } });
    await sender.setParameters(params);
    expect(await transport.configureVideoCodec("screen", "h264")).toEqual(["applied"]);
    expect(sender.getParameters().encodings).toMatchObject([{ codec: h264 }, { codec: h264 }]);
  } finally { transport.close(); }
});

test.each(["new", "retired", "closing", "existing SCTP", "unchanged"] as const)(
  "an input channel arriving during a failed offer retries only a new SCTP need (%s)", async mode => {
    const { transport, send, failed, outgoingFailed, warning } = setup(true, { polite: false });
    const pc = transport.pc;
    const input = Object.assign(new EventTarget(), { label: "piik-input", readyState: "connecting", close: vi.fn() });
    Object.assign(pc, { createDataChannel: vi.fn(() => input), sctp: mode === "existing SCTP" ? { state: "connected" } : null });
    const negotiate = () => pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    try {
      transport.setOutgoing(new Map([["voice", { kind: "voice", stream: new MediaStream([track("audio")]) }]]));
      negotiate();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      transport.signal({ exchangeId: send.mock.calls[0][0].exchangeId, description: { type: "answer", sdp: "answer" } });
      await transport.configureAudio("voice", 64_000);
      if (mode === "unchanged") transport.setInputEnabled(true, false);
      let refuse!: () => void;
      const offer = vi.spyOn(pc, "createOffer").mockImplementationOnce(() => new Promise((_, reject) => {
        refuse = () => reject(new DOMException("offer refused", "OperationError"));
      }));
      negotiate();
      await vi.waitFor(() => expect(offer).toHaveBeenCalledOnce());
      if (mode !== "unchanged") transport.setInputEnabled(true, false);
      if (mode === "retired") input.dispatchEvent(new Event("close"));
      if (mode === "closing") input.readyState = "closing";
      refuse();
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("webrtc", "local-offer-failed", expect.anything(), expect.anything()));
      await transport.configureAudio("voice", 64_000);
      expect(offer).toHaveBeenCalledTimes(mode === "new" ? 2 : 1);
      expect(send).toHaveBeenCalledTimes(mode === "new" ? 2 : 1);
      expect(failed).not.toHaveBeenCalled();
      expect(outgoingFailed).not.toHaveBeenCalled();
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

test.each(["the same microphone", "another microphone", "empty pause", "stuck pause", "stuck then returning", "pause refused", "late pause failure", "remote while denied", "remote while restored", "remote while switching", "lost twice", "a forwarder still waiting for its source", "not admitted again"])(
  "a voice keeps its sender, silent, until its room admits it again (%s)", async scenario => {
    const { add, send, transport } = setup(true);
    const microphone = track("audio"), other = track("audio");
    const write = (flows: Record<string, MediaStreamTrack | null>, returning: string[] = []) => transport.setOutgoing(new Map(Object.entries(flows)
      .map(([id, source]) => [id, { kind: "voice", voice: "room/speaker", stream: source && new MediaStream([source]) }])), false, new Set(returning));
    const offered = () => send.mock.calls.flatMap(([payload]) => payload.description?.type === "offer" ? [payload.tracks] : []);
    try {
      write({ before: microphone });
      const transceiver: ReturnType<typeof add> = add.mock.results[0].value;
      const { sender } = transceiver;
      await sender.setParameters({ encodings: [{ active: true }] } as RTCRtpSendParameters);
      const sending = () => transceiver.direction !== "stopped" && sender.track?.readyState === "live" && sender.getParameters().encodings[0].active;
      transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
      await vi.waitFor(() => expect(offered()).toHaveLength(1));
      const [{ streamId }] = offered()[0];
      const answer = () => transport.signal({ exchangeId: send.mock.lastCall![0].exchangeId, description: { type: "answer", sdp: "answer" }, tracks: [] });
      answer();

      if (scenario === "empty pause" || scenario.startsWith("stuck")) {
        await new Promise(resolve => setTimeout(resolve, 0));
        const read = sender.getParameters.bind(sender), apply = sender.setParameters.bind(sender);
        const get = vi.spyOn(sender, "getParameters");
        if (scenario === "empty pause") get.mockImplementation(() => ({ ...read(), encodings: [] }));
        const writeParams = vi.spyOn(sender, "setParameters").mockImplementation(parameters =>
          parameters.encodings[0]?.active === false ? new Promise<void>(() => {}) : apply(parameters));
        write({}, ["room/speaker"]);
        await vi.waitFor(() => expect(get).toHaveBeenCalled());
        if (scenario !== "empty pause") expect(writeParams).toHaveBeenCalledOnce();
        if (scenario === "stuck then returning") write({ after: other });
        if (scenario === "stuck pause") write({});
        await vi.waitFor(() => expect(transceiver.stop).toHaveBeenCalledOnce());
        expect(microphone.stop).not.toHaveBeenCalled();
        if (scenario === "stuck then returning") {
          await vi.waitFor(() => expect(offered().at(-1)?.[0]?.flowId).toBe("after"));
          expect(add.mock.results.at(-1)!.value.sender.track).toBe(other);
        }
        return;
      }
      if (scenario === "late pause failure" || scenario.startsWith("remote")) {
        let rejectPause!: (error: Error) => void;
        const pause = new Promise<void>((_, reject) => { rejectPause = reject; });
        const apply = sender.setParameters.bind(sender);
        const change = vi.spyOn(sender, "setParameters").mockImplementation(parameters =>
          parameters.encodings[0]?.active === false ? pause : apply(parameters));
        write({}, ["room/speaker"]);
        await vi.waitFor(() => expect(change.mock.calls.some(([params]) => params.encodings[0]?.active === false)).toBe(true));
        if (scenario.startsWith("remote")) {
          // The new sender has no section in the remote offer.
          if (scenario === "remote while switching") vi.spyOn(transport.pc, "setRemoteDescription").mockResolvedValue();
          transport.signal({ exchangeId: "remote", description: { type: "offer", sdp: "remote" }, tracks: [] });
          if (scenario !== "remote while denied") write({ after: scenario === "remote while switching" ? other : microphone });
          rejectPause(new Error("late pause failure"));
          await vi.waitFor(() => expect(send.mock.calls.some(([s]) => s.exchangeId === "remote")).toBe(true));
          const response = send.mock.calls.find(([s]) => s.exchangeId === "remote")![0];
          if (scenario === "remote while denied") {
            expect(transceiver.stop).toHaveBeenCalledOnce();
            expect(response.tracks).toEqual([]);
            expect(sending()).toBe(false);
          } else {
            const current = add.mock.results.at(-1)!.value.sender;
            expect(current.track).toBe(scenario === "remote while switching" ? other : microphone);
            const tracks = [{ flowId: "after", streamId: current.stream!.id }];
            if (scenario === "remote while switching") {
              expect(response.tracks).toEqual([]);
              expect(offered()[1]).toEqual(tracks);
              expect(offered()).toHaveLength(2);
              return;
            }
            expect(response.tracks).toEqual(tracks);
          }
          expect(offered()).toHaveLength(1);
          return;
        }
        write({ after: microphone });
        rejectPause(new Error("late pause failure"));
        await vi.waitFor(() => expect(offered()[1]).toEqual([{ flowId: "after", streamId }]));
        expect(transceiver.stop).not.toHaveBeenCalled();
        expect(sending()).toBe(true);
        expect(offered()).toHaveLength(2);
        return;
      }
      if (scenario === "pause refused") {
        const apply = sender.setParameters.bind(sender);
        vi.spyOn(sender, "setParameters").mockImplementation(parameters => parameters.encodings[0]?.active === false
          ? Promise.reject(new DOMException("pause refused", "OperationError")) : apply(parameters));
        write({}, ["room/speaker"]);
        await vi.waitFor(() => expect(transceiver.stop).toHaveBeenCalledOnce());
        expect(sending()).toBe(false);
        return;
      }
      write({}, ["room/speaker"]);
      await vi.waitFor(() => expect(sending()).toBe(false));
      expect(transceiver.stop).not.toHaveBeenCalled();
      if (scenario === "not admitted again") {
        write({});
        expect(transceiver.stop).toHaveBeenCalledOnce();
        return;
      }
      if (scenario === "a forwarder still waiting for its source") {
        write({ after: null }, ["room/speaker"]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(sending()).toBe(false);
      }
      if (scenario === "lost twice") {
        write({ between: microphone }, ["room/speaker"]);
        await vi.waitFor(() => expect([sending(), offered().at(-1)]).toEqual([true, [{ flowId: "between", streamId }]]));
        write({}, ["room/speaker"]);
        await vi.waitFor(() => expect(sending()).toBe(false));
      }
      const source = scenario === "another microphone" ? other : microphone;
      const replace = sender.replaceTrack.bind(sender);
      let activeAtReplace: boolean | undefined;
      vi.spyOn(sender, "replaceTrack").mockImplementation(async next => {
        activeAtReplace = sending();
        await replace(next);
      });
      write({ after: source }, ["room/speaker"]);
      await vi.waitFor(() => expect(sending()).toBe(true));
      await vi.waitFor(() => expect(sender.track).toBe(source));
      if (scenario === "another microphone") expect(activeAtReplace).toBe(false);
      expect(add).toHaveBeenCalledOnce();
      if (scenario === "lost twice") answer();
      // The receiver hears it on the track it has, under the new name.
      await vi.waitFor(() => expect(offered().at(-1)).toEqual([{ flowId: "after", streamId }]));
      answer();
      write({ after: source });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(offered()).toHaveLength(scenario === "lost twice" ? 3 : 2);
    } finally { transport.close(); }
  });

// An App repeats in every answer the layer states of the first offer it read, and the browser applies them.
test("a screen its App viewer joined while paused goes on sending after the resume and any later answer", async () => {
  const { add, send, transport } = setup(true, { canReceiveVideoLayers: true });
  const screen = { kind: "screen" as const, stream: new MediaStream([track("video")]) };
  const publish = (paused: boolean) => transport.setOutgoing(new Map([["screen", { ...screen, paused }]]));
  const sender = () => add.mock.results[0].value.sender;
  const layers = () => sender().getParameters().encodings.map((e: RTCRtpEncodingParameters) => e.active);
  const answered = vi.spyOn(transport.pc, "setRemoteDescription").mockImplementation(async () => {
    const parameters = sender().getParameters();
    for (const encoding of parameters.encodings) encoding.active = false;
    await sender().setParameters(parameters);
  });
  const exchange = async (count: number) => {
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count));
    transport.signal({ exchangeId: send.mock.lastCall![0].exchangeId, description: { type: "answer", sdp: "answer" } });
    await vi.waitFor(() => expect(answered).toHaveBeenCalledTimes(count));
  };
  try {
    publish(true);
    await exchange(1);
    await vi.waitFor(() => expect(layers()).toEqual([false, false]));
    publish(false);
    await vi.waitFor(() => expect(layers()).toEqual([true, true]));
    await exchange(2);
    await vi.waitFor(() => expect(layers()).toEqual([true, true]));
  } finally { transport.close(); }
});

test("App simulcast and Browser direct keep independent ceilings across a shared capture resize", async () => {
  const app = setup(true, { canReceiveVideoLayers: true });
  const browser = setup(true, { canReceiveVideoLayers: false });
  const source = track("video");
  let size = { width: 2560, height: 1440 };
  source.getSettings = () => size;
  source.clone = () => Object.assign(track("video"), { getSettings: source.getSettings });
  const stream = new MediaStream([source]);
  const profile = { resolution: { width: 1920, height: 1080 }, maxFramerate: 60, maxBitrate: 8_000_000 };
  const output = new Map([["screen", { kind: "screen" as const, stream, profile }]]);
  const params = (peer: typeof app) => peer.add.mock.results[0].value.sender.getParameters().encodings
    .map((e: RTCRtpEncodingParameters) => [e.rid, e.scaleResolutionDownBy, e.maxBitrate, e.maxFramerate]);
  try {
    for (const peer of [app, browser]) {
      peer.transport.setOutgoing(output);
      Object.assign(peer.add.mock.results[0].value.sender, { getStats: async () => new Map() });
      await peer.transport.configureVideo("screen", profile);
    }
    expect(params(app)).toEqual([["q", 8 / 3, 2_000_000, 60], ["h", 4 / 3, 8_000_000, 60]]);
    expect(params(browser)).toEqual([[undefined, 4 / 3, 8_000_000, 60]]);
    size = { width: 960, height: 540 };
    for (const peer of [browser, app]) expect(peer.transport.refreshScreenSize("screen")).toBe(true);
    await vi.waitFor(() => {
      expect(params(app)).toEqual([["q", 2, 500_000, 60], ["h", 1, 8_000_000, 60]]);
      expect(params(browser)).toEqual([[undefined, 1, 8_000_000, 60]]);
    });
    await app.transport.configureVideo("screen", { ...profile, maxBitrate: 4_000_000 });
    expect(params(app)).toEqual([["q", 2, 250_000, 60], ["h", 1, 4_000_000, 60]]);
    expect(params(browser)).toEqual([[undefined, 1, 8_000_000, 60]]);
  } finally { app.transport.close(); browser.transport.close(); }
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

test("ordinary export retains bounded anonymous screen counters from existing reads after retirement", async () => {
  const { add, transport } = setup();
  const getStats = vi.fn(async (): Promise<RTCStatsReport> => {
    const n = ++reads;
    const row = { type: "outbound-rtp", kind: "video", id: "private-row", rid: "private-layer",
      mediaSourceId: "private-source", ssrc: 8675309, timestamp: n * 1_000,
      encoderImplementation: n < 121 ? "private-first" : "private-second",
      framesSent: n + 1, framesEncoded: n + 2, bytesSent: 5 * n, qualityLimitationReason: "cpu", frameWidth: 1280, frameHeight: 720 };
    if (n === 120) return new Map([["private-row", { ...row, timestamp: 119_000, framesSent: 120, framesEncoded: 121 }]]) as unknown as RTCStatsReport;
    return new Map<string, unknown>([["private-row", row], ["private-source",
      { type: "media-source", kind: "video", frames: n + 3, width: 1920, height: 1080, trackIdentifier: "private-track" }]]) as unknown as RTCStatsReport;
  });
  let reads = 0;
  try {
    const capture = Object.assign(track("video"), { id: "private-capture", enabled: true, muted: false,
      stats: { deliveredFrames: 74, discardedFrames: 3, totalFrames: 77 } });
    transport.setOutgoing(new Map([["private-flow", { kind: "screen", stream: new MediaStream([capture]) }]]));
    Object.assign(add.mock.results[0].value.sender, { getStats });
    vi.stubGlobal("document", { hidden: false, hasFocus: () => false });
    for (let n = 0; n < 121; n++) await transport.screenLimited("private-flow");
    capture.stats.deliveredFrames++;
    getStats.mockResolvedValueOnce(new Map() as RTCStatsReport);
    await transport.screenLimited("private-flow");
    Object.defineProperty(capture, "stats", { get() { throw new Error("unavailable"); } });
    vi.stubGlobal("document", { hidden: true, hasFocus: () => false });
    getStats.mockResolvedValueOnce(new Map([["reset", {
      type: "outbound-rtp", kind: "video", id: "private-row", rid: "private-layer",
      mediaSourceId: "private-source", ssrc: 8675309, timestamp: 124000, framesSent: 0, framesEncoded: 1, frameWidth: 0, frameHeight: 0,
    }]]) as unknown as RTCStatsReport);
    await transport.screenLimited("private-flow");
  } finally { transport.close(); }
  const report = JSON.parse(await browserDiagnostics.exportBrowserDebug());
  expect(getStats).toHaveBeenCalledTimes(123);
  const recent = report.state.find((e: { event: string }) => e.event === "screen-progress")?.details.samples;
  expect(recent).toHaveLength(120);
  expect(recent.at(-4).timestamp).toBe(recent.at(-5).timestamp);
  expect(recent.at(-4).series).toBe(recent.at(-5).series);
  expect(recent.at(-3).series).not.toBe(recent.at(-4).series);
  expect(recent.at(-3)).toMatchObject({ sourceWidth: 1920, sourceHeight: 1080, hidden: false, focused: false, timestamp: 121000,
    captureEnabled: true, captureMuted: false, captureDelivered: 74, captureDiscarded: 3,
    framesSent: 122, framesEncoded: 123, bytesSent: 605, sourceFrames: 124, width: 1280, height: 720, limitation: "cpu" });
  expect(recent.at(-2)).toMatchObject({ timestamp: null, captureDelivered: 75, framesSent: null, framesEncoded: null, sourceFrames: null, limitation: null });
  expect(recent.at(-1)).toMatchObject({ slot: recent.at(-3).slot, captureDelivered: null, hidden: true, framesSent: 0, framesEncoded: 1, bytesSent: null });
  expect(recent.at(-1)).toMatchObject({ sourceWidth: null, sourceHeight: null, width: null, height: null });
  expect(recent.at(-1).series).not.toBe(recent.at(-3).series);
  expect(JSON.stringify(recent)).not.toMatch(/private-|8675309/);
  expect(report.events.some((e: { event: string }) => e.event === "screen-progress")).toBe(false);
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

test("screen limitation follows the active RTP stream across cached reads and codec changes", async () => {
  const { add, transport } = setup();
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([track("video")]) }]]));
    Object.assign(transport.pc, { connectionState: "connected" });
    const sender = add.mock.results[0].value.sender as unknown as RTCRtpSender;
    sender.getParameters = () => ({ encodings: [{ maxBitrate: 4_000_000 }] } as RTCRtpSendParameters);
    const read = (timestamp: number, mimeType: string, ssrc?: number, layers = ["q"]) => {
      const codecId = `codec-${timestamp}`;
      const rows = layers.map(rid => ({
        id: rid, type: "outbound-rtp", kind: "video", timestamp, codecId, ssrc, rid,
        targetBitrate: 500_000, qualityLimitationReason: "bandwidth",
        qualityLimitationDurations: { none: 0, cpu: 0, other: 0, bandwidth: timestamp / 1000 },
      }));
      const report = new Map<string, unknown>(rows.map(row => [row.id, row]));
      report.set(codecId, { id: codecId, type: "codec", mimeType });
      sender.getStats = async () => report as RTCStatsReport;
      return transport.screenLimited("screen");
    };
    expect(await read(1000, "video/H264")).toBeNull();
    expect(await read(2000, "video/H264")).toEqual([1000, 2000, true]);
    expect(await read(2000, "video/AV1")).toBeNull();
    expect(await read(3000, "video/AV1")).toEqual([2000, 3000, true]);
    expect(await read(4000, "video/H264", 1)).toBeNull();
    expect(await read(5000, "video/H264", 2)).toBeNull();
    expect(await read(6000, "video/H264", 2)).toEqual([5000, 6000, true]);
    expect(await read(7000, "video/H264", 2, ["q", "h"])).toBeNull();
    expect(await read(8000, "video/H264", 2, ["h", "q"])).toEqual([7000, 8000, true]);
    expect(await read(8000, "video/H264", 2)).toBeNull();
    expect(await read(9000, "video/H264", 2)).toEqual([8000, 9000, true]);
    expect(await read(8500, "video/H264", 2)).toBeNull();
    expect(await read(9500, "video/H264", 2)).toBeNull();
    // After a clock reset two new readings still suffice.
    expect(await read(100, "video/H264", 2)).toBeNull();
    expect(await read(200, "video/H264", 2)).toBeNull();
    expect(await read(300, "video/H264", 2)).toEqual([200, 300, true]);
    expect(await read(9500, "video/H264", 2, [])).toBeNull();
    expect(await read(10500, "video/H264", 2)).toBeNull();
    expect(await read(11500, "video/H264", 2)).toEqual([10500, 11500, true]);
  } finally { transport.close(); }
});

test.each(["single", "simulcast"])("a late %s layer cannot reopen a clear window or anchor the next one", async mode => {
  const { add, transport } = setup();
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([track("video")]) }]]));
    Object.assign(transport.pc, { connectionState: "connected" });
    const sender = add.mock.results[0].value.sender as RTCRtpSender;
    sender.getParameters = () => ({ encodings: [{ maxBitrate: 4_000_000 }] } as RTCRtpSendParameters);
    const read = (low: number, high: number, target: number) => {
      const times = mode === "single" ? [low] : [low, high];
      sender.getStats = async () => new Map(times.map((timestamp, index) => [String(index), {
        id: String(index), type: "outbound-rtp", kind: "video", timestamp, targetBitrate: target / times.length,
        qualityLimitationReason: "bandwidth",
        qualityLimitationDurations: { none: 0, cpu: 0, other: 0, bandwidth: timestamp / 1000 },
      }])) as unknown as RTCStatsReport;
      return transport.screenLimited("screen");
    };
    expect(await read(12_000, 12_000, 4_000_000)).toBeNull();
    expect(await read(13_000, 13_000, 4_000_000)).toEqual([12_000, 13_000, false]);
    expect(await read(7_000, 13_500, 1_000_000)).toBeNull();
    expect(await read(14_000, 14_000, 1_000_000)).toBeNull();
    expect(await read(15_000, 15_000, 1_000_000)).toEqual([14_000, 15_000, true]);
  } finally { transport.close(); }
});

test("a silent sender cannot hold up another screen's limitation window", async () => {
  vi.useFakeTimers();
  const silent = setup(), healthy = setup();
  try {
    for (const { transport } of [silent, healthy]) {
      transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([track("video")]) }]]));
    }
    Object.assign(silent.add.mock.results[0].value.sender, { getStats: () => new Promise(() => {}) });
    let timestamp = 1_000;
    Object.assign(healthy.add.mock.results[0].value.sender, {
      getParameters: () => ({ encodings: [{ maxBitrate: 4_000_000 }] }),
      getStats: async () => new Map([["video", {
        id: "video", type: "outbound-rtp", kind: "video", timestamp, targetBitrate: 1_000_000,
        qualityLimitationReason: "bandwidth",
        qualityLimitationDurations: { none: 0, cpu: 0, other: 0, bandwidth: timestamp / 1_000 },
      }]]),
    });
    await healthy.transport.screenLimited("screen");
    timestamp = 2_000;
    const observed = vi.fn();
    void Promise.all([silent, healthy].map(peer => peer.transport.screenLimited("screen"))).then(observed);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(observed).toHaveBeenCalledWith([null, [1_000, 2_000, true]]);
  } finally { silent.transport.close(); healthy.transport.close(); }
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
function livePoolTransportHarness(codecs: RTCRtpCodec[] = [vp8], targetBitrate = 5_000_000) {
  vi.useFakeTimers();
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs }) });
  const carrierTracks: Array<{ requestFrame: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal("document", { createElement: () => ({
    width: 0, height: 0,
    getContext: () => ({ fillStyle: "", fillRect: () => undefined }),
    captureStream: () => {
      const carrierTrack = Object.assign(new EventTarget(), {
        kind: "video", readyState: "live", enabled: true, contentHint: "",
        stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: 16, height: 16 }),
      });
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
    getAudioTracks() { return this.tracks.filter(item => item.kind === "audio"); }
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
    row.bytes += row.fps > 0 ? Math.min(62_500, Math.floor(targetBitrate / 16)) : 0;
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
            active: true, targetBitrate, frameWidth: 1920, frameHeight: 1080, framesPerSecond: 30,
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
  const createPeer = (video: MediaStreamTrack, audio: MediaStreamTrack, { paused = false, pooled = true, codec, layered, relay }: {
    paused?: boolean; pooled?: boolean; codec?: BrowserVideoCodecPreference; layered?: boolean; relay?: boolean;
  } = {}) => {
    const outgoingFailed = vi.fn(), failed = vi.fn();
    let transport!: ChannelTransport;
    transport = new ChannelTransport({
      polite: true, iceServers: [], videoPool: pooled ? pool : undefined, canReceiveVideoLayers: layered,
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
    const stream = new MediaStream([video, audio]);
    const publish = (choice?: BrowserVideoCodecPreference) => transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream, profile, paused, codec: choice, fixedVideoCodec: relay }],
    ]));
    publish(codec);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    const sender = (kind: string) => transport.pc.getSenders().find(s => s.track?.kind === kind) as unknown as WireSender;
    const carrierTrack = carrierTracks.at(-1)!;
    return { transport, publish, sender, videoSender: sender("video"), audioSender: sender("audio"), carrierTrack, outgoingFailed, failed };
  };

  return { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer };
}

test.each(["audio", "video", "video commit", "codec"] as const)(
  "a retired flow settles its queued %s edit without bypassing another flow's write", async kind => {
    const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness([vp8, h264]);
    const video = makeVideoTrack(), audio = makeAudioTrack();
    const { transport, audioSender, failed } = createPeer(video, audio, { pooled: false });
    const screen = { kind: "screen" as const, stream: new MediaStream([video, audio]), profile };
    const other = () => ({ ...screen, stream: new MediaStream([makeVideoTrack(), makeAudioTrack()]),
      codec: automaticVideoCodecPreference("vp8") });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    try {
      transport.setOutgoing(new Map([["screen", screen], ["other", other()]]));
      await vi.advanceTimersByTimeAsync(0);
      const retired = transport.pc.getSenders().slice(2).map(sender => vi.spyOn(sender, "setParameters").mockClear());
      const edit = () => kind === "audio" ? transport.configureAudio("other", 96_000)
        : kind === "codec" ? transport.configureVideoCodec("other", "h264")
        : transport.configureVideo("other", { ...profile, maxFramerate: 15 });
      // The video edit queues its commit only after the first read and any pool handoff.
      const early = kind === "video commit" ? edit() : undefined;
      audioSender.setParameters.mockClear().mockReturnValueOnce(blocked);
      const head = transport.configureAudio("screen", 80_000);
      const done = vi.fn();
      const pending = (early ?? edit()).then(done);
      await vi.advanceTimersByTimeAsync(0);
      expect(audioSender.setParameters).toHaveBeenCalledOnce();
      expect(done).not.toHaveBeenCalled();
      transport.setOutgoing(new Map([["screen", screen]]));
      transport.setOutgoing(new Map([["screen", screen], ["other", other()]]));
      const next = transport.configureAudio("other", 112_000);
      const audioWrite = vi.spyOn(transport.pc.getSenders().at(-1)!, "setParameters");
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledWith(kind === "codec" ? ["unavailable"] : undefined);
      expect(audioWrite).not.toHaveBeenCalled();
      release();
      await Promise.all([head, pending, next]);
      for (const write of retired) expect(write).not.toHaveBeenCalled();
      expect(audioWrite).toHaveBeenLastCalledWith(expect.objectContaining({ encodings: [expect.objectContaining({ maxBitrate: 112_000 })] }));
      expect(failed).not.toHaveBeenCalled();
    } finally {
      release();
      transport.close();
      pool.dispose();
    }
  },
);

test("a failed sender releases queued source edits before the flow leaves the plan", async () => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const { transport, audioSender, outgoingFailed, failed } = createPeer(video, audio, { pooled: false });
  const screen = { kind: "screen" as const, stream: new MediaStream([video, audio]), profile };
  const other = makeVideoTrack("other");
  const clone = await import("../src/client/media/sender-video-track");
  const cloneTrack = clone.cloneSenderVideoTrack;
  let end!: () => void, release!: () => void;
  vi.spyOn(clone, "cloneSenderVideoTrack").mockImplementation((source, hint, ended) => {
    const copy = cloneTrack(source, hint, ended);
    if (source === other) end = () => ended(copy);
    return copy;
  });
  try {
    const plan = new Map([["screen", screen], ["other", { ...screen, stream: new MediaStream([other, makeAudioTrack("other")]) }]]);
    transport.setOutgoing(plan);
    await vi.advanceTimersByTimeAsync(0);
    audioSender.setParameters.mockClear().mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    const head = transport.configureAudio("screen", 80_000);
    const edits = () => Promise.all([transport.configureAudio("other", 96_000),
      transport.configureVideo("other", { ...profile, maxFramerate: 15 })]);
    const settled = vi.fn();
    const pending = edits().then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    end();
    expect(outgoingFailed).toHaveBeenCalledExactlyOnceWith("other");
    const late = edits().then(settled);
    const next = transport.configureAudio("screen", 112_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledTimes(2);
    expect(audioSender.setParameters).toHaveBeenCalledOnce();
    release();
    await Promise.all([head, pending, late, next]);
    expect(audioSender.setParameters).toHaveBeenCalledTimes(2);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    release?.();
    transport.close();
    pool.dispose();
  }
});

test.each(["unsubscribe", "close", "refuse"])("a live audio bitrate edit follows its sender (%s)", async outcome => {
  const { pool, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const { transport, audioSender } = createPeer(makeVideoTrack(), makeAudioTrack());
  try {
    await vi.advanceTimersByTimeAsync(0);
    const refusal = new DOMException("audio sender refused", "AbortError");
    audioSender.setParameters.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (outcome === "refuse") throw refusal;
      if (outcome === "unsubscribe") transport.setOutgoing(new Map());
      else transport.close();
    });
    const edit = transport.configureAudio("screen", 96_000);
    if (outcome === "refuse") await expect(edit).rejects.toBe(refusal);
    else await expect(edit).resolves.toBeUndefined();
    expect(audioSender.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      encodings: [expect.objectContaining({ maxBitrate: 96_000 })],
    }));
  } finally {
    transport.close();
    pool.dispose();
  }
});

test.each(["running", "resumed", "expired"] as const)("ordinary startup survives carrier rollback (%s)", async mode => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness([vp8], mode === "expired" ? 228_333 : undefined);
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const a = createPeer(video, audio), b = createPeer(video, audio);
  const sender = a.videoSender, ordinary = sender.track;
  const preference = () => sender.getParameters().degradationPreference;
  const pauseShare = (paused: boolean) => {
    for (const peer of [a, b]) peer.transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused }],
    ]));
  };
  const trace = vi.spyOn(browserDiagnostics, "debugEvent");
  const decisions = () => trace.mock.calls.filter(([, event]) => event === "screen-startup").map(([, , row]) => row);
  let refuse!: (error: Error) => void;
  try {
    for (const peer of [a, b]) {
      peer.videoSender.framesEncoded = mode === "expired" && peer === a ? 5 : 4;
      await peer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
    }
    await vi.advanceTimersByTimeAsync(2_000);
    if (mode === "expired") expect(decisions()).toMatchObject([{ reason: "low-target", framesEncoded: 5 }]);
    expect(preference()).toBe("maintain-resolution");
    // Hold installation after replaceTrack, before the shared carrier is accepted.
    sender.setParameters.mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = reject; }));
    const [row] = producers.values();
    row.onFrame(makeFrame(1920, 1080, "key", 200));
    for (const peer of [a, b]) await peer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
    expect(sender.track).toBe(a.carrierTrack);
    expect(refuse).toBeTypeOf("function");
    if (mode === "expired") {
      // The low-target deadline is at 2,500 ms. Roll back at 2,600 ms, still paused.
      pauseShare(true);
      await vi.advanceTimersByTimeAsync(600);
    } else if (mode === "resumed") {
      pauseShare(true);
      await vi.advanceTimersByTimeAsync(150);
      pauseShare(false);
    }
    refuse(new Error("carrier parameters refused"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.track).toBe(ordinary);
    expect(b.videoSender.track).toBe(b.carrierTrack);
    expect(a.outgoingFailed).not.toHaveBeenCalled();
    expect(a.audioSender.track).toBe(audio);
    expect(preference()).toBe("maintain-resolution");
    if (mode === "expired") {
      expect(sender.getParameters().encodings[0].active).toBe(false);
      sender.setParameters.mockClear();
      await vi.advanceTimersByTimeAsync(500);
      expect(sender.setParameters).not.toHaveBeenCalled();
      expect(decisions()).toHaveLength(1);
      pauseShare(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(sender.getParameters().encodings[0].active).toBe(true);
      expect(decisions()).toMatchObject([{ reason: "low-target" }, { reason: "deadline" }]);
    } else {
      sender.framesEncoded = 30;
      await vi.advanceTimersByTimeAsync(4_000);
    }
    expect(preference()).toBe("balanced");
  } finally {
    a.transport.close();
    b.transport.close();
    pool.dispose();
  }
});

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

test.each(["sync", "queued", "reading", "paused", "known", "projected"] as const)("keeps a shared edit together across independent sender queues (%s)", async mode => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const first = createPeer(video, audio), sibling = createPeer(video, audio);
  try {
    await vi.advanceTimersByTimeAsync(1_500);
    const [producer, row] = [...producers][0];
    row.onFrame(makeFrame(1920, 1080, "key", 300));
    for (const viewer of [first, sibling]) {
      await viewer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 300));
      expect(viewer.videoSender.track?.getSettings().width).toBe(16);
    }
    const sender = first.videoSender;
    const original = sender.getStats.getMockImplementation()!;
    sender.getStats.mockImplementation(async () => {
      const report = await original();
      if (mode !== "known") delete report.get("video").targetBitrate;
      return report;
    });
    if (mode === "paused") first.transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused: true }]]));
    await vi.advanceTimersByTimeAsync(500);
    let release: (() => void) | undefined;
    if (mode !== "sync") {
      sibling.audioSender.setParameters.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      void sibling.transport.configureAudio("screen", 80_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toBeDefined();
    }
    let reportReady: (() => void) | undefined;
    if (mode === "reading") {
      sender.getStats.mockImplementationOnce(() => new Promise(resolve => { reportReady = () => resolve(original()); }));
      await vi.advanceTimersByTimeAsync(500);
      expect(reportReady).toBeDefined();
    }
    sender.replaceTrack.mockClear();
    sender.setParameters.mockClear();
    const next = { ...profile, maxFramerate: 60 };
    const edits = Promise.allSettled([first, sibling].map(viewer => mode === "projected"
      ? viewer.transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile: next }]]))
      : viewer.transport.configureVideo("screen", next)));
    await vi.advanceTimersByTimeAsync(0);
    reportReady?.();
    await vi.advanceTimersByTimeAsync(600);
    release?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sender.replaceTrack).not.toHaveBeenCalled();
    expect((await edits).map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(sender.track).toBe(first.carrierTrack);
    expect(sibling.videoSender.track).toBe(sibling.carrierTrack);
    expect(producer.update).toHaveBeenCalledOnce();
    expect(sender.setParameters.mock.calls.filter(args => args.length > 1)).toHaveLength(0);
  } finally { first.transport.close(); sibling.transport.close(); pool.dispose(); }
});

test.each(["missing", "rejected", "stalled", "disconnect", "paused", "refused"] as const)("a split profile edit settles even without an allocation (%s)", async mode => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const first = createPeer(video, audio), sibling = createPeer(video, audio);
  try {
    await vi.advanceTimersByTimeAsync(1_500);
    const [producer, row] = [...producers][0];
    row.onFrame(makeFrame(1920, 1080, "key", 300));
    for (const viewer of [first, sibling]) {
      await viewer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 300));
      expect(viewer.videoSender.track?.getSettings().width).toBe(16);
    }
    const sender = first.videoSender;
    const original = sender.getStats.getMockImplementation()!;
    sender.getStats.mockImplementation(async () => {
      if (mode === "rejected") throw new Error("stats unavailable");
      if (mode === "stalled") return new Promise<RTCStatsReport>(() => {});
      const report = await original();
      delete report.get("video").targetBitrate;
      return report;
    });
    if (mode === "refused") sender.replaceTrack.mockRejectedValueOnce(new Error("refused"));
    if (mode === "paused") first.transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused: true }]]));
    if (mode === "disconnect") Object.assign(first.transport.pc, { connectionState: "disconnected" });
    let result = "pending";
    const next = { ...profile, maxFramerate: 60 };
    void first.transport.configureVideo("screen", next).then(() => { result = "accepted"; }, () => { result = "refused"; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(result).toBe(mode === "refused" ? "refused" : "accepted");
    expect(sender.track?.getSettings().width).toBe(mode === "refused" ? 16 : 1920);
    if (mode !== "refused") expect(sender.getParameters().encodings[0].maxFramerate).toBe(60);
    if (mode === "paused") expect(sender.track?.enabled).toBe(false);
    expect(first.audioSender.track).toBe(audio);
    expect(sibling.videoSender.track?.getSettings().width).toBe(16);
    expect(producer.update).not.toHaveBeenCalled();
    expect(producer.dispose).not.toHaveBeenCalled();
    expect(first.outgoingFailed).not.toHaveBeenCalled();
  } finally { first.transport.close(); sibling.transport.close(); pool.dispose(); }
});

test.each(["unsubscribe", "close"])("a viewer leaving during a shared quality edit does not cause rollback (%s)", async exit => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const viewers = [createPeer(video, audio), createPeer(video, audio)];
  try {
    await vi.advanceTimersByTimeAsync(1_500);
    const [producer, row] = [...producers][0];
    row.onFrame(makeFrame(1920, 1080, "key", 300));
    for (const viewer of viewers) {
      await viewer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 300));
      expect(viewer.videoSender.track?.getSettings().width).toBe(16);
    }
    const next = { ...profile, maxFramerate: 60 };
    const edits = Promise.allSettled(viewers.map(viewer => viewer.transport.configureVideo("screen", next)));
    await vi.advanceTimersByTimeAsync(0);
    if (exit === "unsubscribe") viewers[1].transport.setOutgoing(new Map());
    else viewers[1].transport.close();
    await vi.advanceTimersByTimeAsync(500);
    expect((await edits).map(edit => edit.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(producer.update).toHaveBeenLastCalledWith(next, profile.maxBitrate);
    expect(producer.dispose).not.toHaveBeenCalled();
  } finally {
    for (const viewer of viewers) viewer.transport.close();
    pool.dispose();
  }
});

test.each(["return", "rollback", "late rollback"])("does not join ordinary limitation readings across a carrier %s", async mode => {
  const { pool, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const a = createPeer(video, audio), b = createPeer(video, audio);
  const sender = a.videoSender;
  let targetBitrate = 2_000_000;
  for (const peer of [a, b]) {
    const original = peer.videoSender.getStats.getMockImplementation()!;
    peer.videoSender.getStats.mockImplementation(async () => {
      const report = await original();
      Object.assign(report.get("video"), {
        targetBitrate: peer === a ? targetBitrate : 2_000_000, qualityLimitationReason: "bandwidth",
        qualityLimitationDurations: { none: 0, cpu: 0, other: 0, bandwidth: Date.now() / 1000 },
      });
      return report;
    });
  }
  try {
    for (const peer of [a, b]) {
      peer.videoSender.framesEncoded = 5;
      await peer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 50));
    }
    await vi.advanceTimersByTimeAsync(2000);
    const [row] = producers.values();
    let release!: () => void;
    if (mode === "late rollback") {
      const captured = await sender.getStats();
      sender.getStats.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(captured); }));
    }
    const reading = a.transport.screenLimited("screen");
    if (mode !== "late rollback") expect(await reading).toBeNull();
    if (mode !== "return") sender.setParameters.mockRejectedValueOnce(new Error("carrier parameters refused"));
    row.onFrame(makeFrame(1920, 1080, "key", 200));
    for (const peer of [a, b]) await peer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 200));
    if (mode === "return") {
      expect(sender.track?.getSettings().width).toBe(16);
      expect(sender.getParameters().degradationPreference).toBe("maintain-framerate");
      targetBitrate = 500_000;
    } else {
      expect(sender.replaceTrack).toHaveBeenCalledWith(a.carrierTrack);
      expect(sender.track?.getSettings().width).toBe(1920);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(sender.track?.getSettings().width).toBe(1920);
    expect(b.videoSender.track?.getSettings().width).toBe(16);
    if (mode === "late rollback") {
      release();
      expect(await reading).toBeNull();
    }
    expect(sender.getParameters().degradationPreference).toBe("balanced");
    expect(await a.transport.screenLimited("screen")).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await a.transport.screenLimited("screen")).toEqual([Date.now() - 1000, Date.now(), true]);
    if (mode === "return") {
      targetBitrate = 2_000_000;
      await sender.emitOwnFrame(makeFrame(1920, 1080, "key", 300));
      await vi.advanceTimersByTimeAsync(1500);
      row.onFrame(makeFrame(1920, 1080, "key", 400));
      await sender.emitOwnFrame(makeFrame(1920, 1080, "delta", 400));
      const count = sender.written.length;
      row.onFrame(makeFrame(1920, 1080, "delta", 450));
      await sender.emitOwnFrame(makeFrame(16, 16, "key", 500));
      expect(sender.written).toHaveLength(count);
      row.onFrame(makeFrame(1920, 1080, "key", 550));
      await vi.advanceTimersByTimeAsync(0);
      expect(sender.written.slice(count)).toMatchObject([{ type: "key", timestamp: 500 }]);
      expect(sender.track?.getSettings().width).toBe(16);
      expect(sender.getParameters().degradationPreference).toBe("maintain-framerate");
      expect(producers.size).toBe(1);
    }
    expect(a.audioSender.track).toBe(audio);
    expect(b.audioSender.track).toBe(audio);
  } finally {
    a.transport.close(); b.transport.close(); pool.dispose();
  }
  if (mode === "rollback") {
    // Only A was sampled, once before the failed carrier switch and twice after restoration.
    const report = JSON.parse(await browserDiagnostics.exportBrowserDebug());
    const samples = report.state.find((e: { event: string }) => e.event === "screen-progress").details.samples;
    const [before, restored, next] = samples.slice(-3);
    expect(before).toMatchObject({ slot: expect.any(Number), series: expect.any(Number), pooled: false, width: 1920 });
    expect(restored).toMatchObject({ slot: before.slot, series: expect.any(Number), pooled: false, width: 1920 });
    expect(restored.series).not.toBe(before.series);
    expect(next).toMatchObject({ slot: before.slot, series: restored.series, timestamp: restored.timestamp + 1000 });
  }
});

test("a second viewer shares one producer key without reconfiguring the incumbent before adoption", async () => {
  const { pool, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness([h264]);
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const first = createPeer(video, audio);
  let second: ReturnType<typeof createPeer> | undefined;
  // Exercise the real producer parameter queue with an isolated encoder sender.
  vi.mocked(BrowserEncodingProducer.prototype.requestKey).mockRestore();
  const setParameters = vi.fn(async (_parameters: RTCRtpSendParameters, _options: unknown) => {});
  const start = vi.mocked(BrowserEncodingProducer.prototype.start).getMockImplementation()!;
  vi.mocked(BrowserEncodingProducer.prototype.start).mockImplementation(async function (this: BrowserEncodingProducer, budget) {
    Object.assign(this, { videoSender: { getParameters: () => ({ encodings: [{}] }), setParameters } });
    await start.call(this, budget);
  });
  try {
    first.videoSender.framesEncoded = 6;
    await first.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 100));
    await vi.advanceTimersByTimeAsync(1500);
    first.videoSender.setParameters.mockClear();
    second = createPeer(video, audio);
    second.videoSender.framesEncoded = 6;
    await second.videoSender.emitOwnFrame(makeFrame(1920, 1080, "key", 200));
    await vi.advanceTimersByTimeAsync(2000);
    expect(producers.size).toBe(1);
    const [producer, row] = [...producers][0];
    expect(first.videoSender.setParameters).not.toHaveBeenCalled();
    expect(first.videoSender.replaceTrack).not.toHaveBeenCalled();
    expect(setParameters.mock.calls.map(([, options]) => options)).toEqual([{ encodingOptions: [{ keyFrame: true }] }]);

    row.onFrame(makeFrame(1920, 1080, "key", 300));
    for (const peer of [first, second]) {
      await peer.videoSender.emitOwnFrame(makeFrame(1920, 1080, "delta", 300));
      expect(peer.videoSender.written.at(-1)?.type).toBe("key");
      expect(peer.videoSender.track).toBe(peer.carrierTrack);
    }
    expect(first.videoSender.replaceTrack).toHaveBeenCalledOnce();
    expect(first.videoSender.setParameters).toHaveBeenCalledOnce();
    second.transport.close();
    await vi.advanceTimersByTimeAsync(1500);
    expect(producer.dispose).not.toHaveBeenCalled();
    expect(first.videoSender.replaceTrack).toHaveBeenCalledOnce();
    expect(first.videoSender.setParameters).toHaveBeenCalledOnce();
    expect(setParameters).toHaveBeenCalledOnce();

    // The selection key went out on the old clock. The first carrier key
    // arrives with a producer delta queued. Keep the clock for a fresh key.
    const count = first.videoSender.written.length;
    row.onFrame(makeFrame(1920, 1080, "delta", 350));
    await first.videoSender.emitOwnFrame(makeFrame(16, 16, "key", 400));
    expect(first.videoSender.written).toHaveLength(count);
    expect(setParameters).toHaveBeenCalledTimes(2);
    row.onFrame(makeFrame(1920, 1080, "key", 450));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.videoSender.written.slice(count)).toMatchObject([{ type: "key", timestamp: 400 }]);
    await first.videoSender.emitOwnFrame(makeFrame(16, 16, "key", 500));
    expect(setParameters).toHaveBeenCalledTimes(3);
    expect(first.audioSender.track).toBe(audio);
  } finally {
    first.transport.close();
    second?.transport.close();
    pool.dispose();
  }
});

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

test.each(["recovers", "stays low", "stalled stats", "inactive", "unknown", "lower cap", "two layers", "one reported layer", "maintain-framerate", "low cap", "relay"] as const)(
  "ordinary startup after five frames with a low target (%s)", async scenario => {
    const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
    if (scenario === "maintain-framerate") profile.degradationPreference = scenario;
    if (scenario === "low cap") profile.maxBitrate = 250_000;
    const { transport, videoSender } = createPeer(makeVideoTrack(), makeAudioTrack(), {
      pooled: false, relay: scenario === "relay", layered: scenario === "one reported layer",
    });
    const stats = videoSender.getStats.getMockImplementation()!;
    const preference = () => videoSender.getParameters().degradationPreference;
    const trace = vi.spyOn(browserDiagnostics, "debugEvent");
    let targetBitrate = 228_333;
    videoSender.getStats.mockImplementation(async () => {
      const report = await stats();
      const video = report.get("video");
      video.targetBitrate = scenario === "unknown" ? undefined : targetBitrate;
      if (scenario === "inactive") video.active = false;
      video.mediaSourceId = "private-source";
      video.ssrc = 8675309;
      if (scenario === "two layers") return new Map([...report, ["other", { ...video, id: "other" }]]) as unknown as RTCStatsReport;
      return report;
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(preference()).toBe("maintain-resolution");
      videoSender.framesEncoded = 5;
      await vi.advanceTimersByTimeAsync(500);
      if (scenario === "recovers" || scenario === "stays low" || scenario === "stalled stats" || scenario === "lower cap") {
        expect(preference()).toBe("maintain-resolution");
        if (scenario === "recovers") targetBitrate = 500_000;
        if (scenario === "lower cap") await transport.configureVideo("screen", { ...profile, maxBitrate: 250_000 });
        if (scenario === "stalled stats") videoSender.getStats.mockImplementation(() => new Promise(() => {}));
        await vi.advanceTimersByTimeAsync(scenario === "recovers" || scenario === "lower cap" ? 499 : 1999);
        expect(preference()).toBe("maintain-resolution");
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(preference()).toBe(profile.degradationPreference);
      const events = trace.mock.calls.filter(([, event]) => event === "screen-startup").map(([, , details]) => details);
      const delayed = ["recovers", "stays low", "stalled stats", "lower cap"].includes(scenario);
      const skipped = ["inactive", "two layers", "one reported layer", "maintain-framerate", "relay"].includes(scenario);
      expect(videoSender.getStats).toHaveBeenCalledTimes(scenario === "stays low" ? 4 : delayed ? 2 : 1);
      expect(events).toHaveLength(skipped ? 0 : delayed ? 2 : 1);
      if (scenario === "recovers") {
        // The first regular sample can already be smaller than the startup sample.
        await vi.advanceTimersByTimeAsync(500);
        videoSender.framesEncoded++;
        const next = await stats();
        Object.assign(next.get("video"), { frameWidth: 1280, frameHeight: 720, targetBitrate });
        next.get("video").mediaSourceId = "private-source";
        next.get("video").ssrc = 8675309;
        videoSender.getStats.mockResolvedValueOnce(next);
        await transport.screenLimited("screen");
        transport.close();
        const report = JSON.parse(await browserDiagnostics.exportBrowserDebug());
        const startup = report.events.filter((e: { event: string }) => e.event === "screen-startup").slice(-2);
        expect(startup.map((e: { details: unknown }) => e.details)).toEqual(events);
        const resize = report.events.filter((e: { event: string }) => e.event === "screen-size").at(-1);
        expect(resize?.details).toMatchObject({ slot: startup[1].details.slot, width: 1280, previousWidth: 1920,
          previousFramesEncoded: 5, framesEncoded: 6 });
        expect(JSON.stringify([startup, resize])).not.toMatch(/private-|8675309/);
      }
      if (!skipped) {
        expect(events[0]).toEqual({ slot: expect.any(Number), reason: delayed ? "low-target" : "release",
          framesEncoded: 5, observedMs: expect.any(Number),
          width: 1920, height: 1080, targetBps: scenario === "unknown" ? null : 228_333,
          ceilingBps: profile.maxBitrate, timestamp: expect.any(Number) });
        if (delayed) {
          const slot = (events[0] as { slot: number }).slot;
          expect(events[1]).toEqual(scenario === "recovers" || scenario === "lower cap"
            ? { slot, reason: "release", width: 1920, height: 1080, targetBps: targetBitrate, framesEncoded: 5, observedMs: expect.any(Number),
              ceilingBps: scenario === "lower cap" ? 250_000 : profile.maxBitrate, timestamp: expect.any(Number) }
            : { slot, reason: "deadline", observedMs: expect.any(Number), framesEncoded: null, width: null, height: null,
              ceilingBps: null, targetBps: null, timestamp: null });
        }
      }
    } finally {
      transport.close();
      pool.dispose();
    }
  },
);

test.each([
  [0, "bitrate"], [4, "rollback"], [4, "preference"], [4, "paused"], [5, "bitrate"],
] as const)("ordinary startup at %i frames survives a same-source %s edit", async (frames, edit) => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const { transport, videoSender } = createPeer(video, audio, { pooled: false });
  const next = { ...profile, maxBitrate: 4_000_000 };
  const update = async (settings: VideoSenderProfile, paused = false) => {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile: settings, paused }]]));
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    await vi.advanceTimersByTimeAsync(0);
    videoSender.framesEncoded = frames;
    await vi.advanceTimersByTimeAsync(500);
    if (edit === "paused") {
      await update(next, true);
      await update(next);
    } else if (edit === "preference") {
      await transport.configureVideo("screen", { ...next, degradationPreference: "maintain-resolution" });
      await transport.configureVideo("screen", { ...next, degradationPreference: "maintain-framerate" });
    } else if (edit === "rollback") {
      videoSender.setParameters.mockRejectedValueOnce(new Error("edit refused"));
      await expect(transport.configureVideo("screen", next)).rejects.toThrow("edit refused");
      await transport.configureVideo("screen", profile);
    } else await transport.configureVideo("screen", next);
    const applied = videoSender.getParameters();
    expect(applied.encodings[0]?.maxBitrate).toBe(edit === "rollback" ? profile.maxBitrate : next.maxBitrate);
    expect(applied.degradationPreference).toBe(frames < 5 ? "maintain-resolution" : "balanced");
    videoSender.framesEncoded = 5;
    await vi.advanceTimersByTimeAsync(500);
    expect(videoSender.getParameters().degradationPreference).toBe(edit === "preference" ? "maintain-framerate" : "balanced");
  } finally {
    transport.close();
    pool.dispose();
  }
});

test("Auto after a refused AV1 answer counts startup frames only on the new sender", async () => {
  const { pool, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness([av1, h264, vp8]);
  const video = makeVideoTrack(), audio = makeAudioTrack();
  const options = { pooled: false, codec: manualVideoCodecPreference("av1") };
  const playing = createPeer(video, audio, options), refused = createPeer(video, audio, options);
  try {
    // The second answer rejects video but keeps the audio section.
    const pc = refused.transport.pc;
    const answer = pc.setRemoteDescription.bind(pc);
    vi.spyOn(pc, "setRemoteDescription").mockImplementationOnce(async description => {
      pc.getTransceivers().find(t => t.sender.track?.kind === "video")!.stop();
      await answer(description);
    });
    await vi.advanceTimersByTimeAsync(0);
    playing.videoSender.framesEncoded = 100;
    await vi.advanceTimersByTimeAsync(500);
    const auto = automaticVideoCodecPreference("h264");
    expect(await playing.transport.configureVideoCodec("screen", "h264", true, false)).toEqual(["applied"]);
    expect(await refused.transport.configureVideoCodec("screen", "h264", true, false)).toEqual([]);
    playing.publish(auto);
    refused.publish(auto);
    pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.advanceTimersByTimeAsync(0);
    expect(playing.sender("video")).toBe(playing.videoSender);
    expect(refused.sender("audio")).toBe(refused.audioSender);
    expect(playing.videoSender.getParameters().degradationPreference).toBe("balanced");
    const fresh = refused.sender("video");
    expect(fresh).not.toBe(refused.videoSender);
    for (const frames of [0, 4, 5]) {
      fresh.framesEncoded = frames;
      await vi.advanceTimersByTimeAsync(500);
      expect(fresh.getParameters().degradationPreference).toBe(frames < 5 ? "maintain-resolution" : "balanced");
    }
  } finally {
    playing.transport.close();
    refused.transport.close();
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

test.each([false, true])("a retired startup read cannot seed a new period of screen statistics (low target %s)", async low => {
  const { pool, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const { transport, videoSender } = createPeer(makeVideoTrack(), makeAudioTrack(), { pooled: false });
  const trace = vi.spyOn(browserDiagnostics, "debugEvent");
  try {
    await vi.advanceTimersByTimeAsync(0);
    videoSender.framesEncoded = 5;
    const sample = await videoSender.getStats();
    if (low) sample.get("video").targetBitrate = 228_333;
    let resolve!: (stats: RTCStatsReport) => void;
    videoSender.getStats.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(500);
    transport.forgetScreenLimit("screen");
    resolve(sample);
    if (low) videoSender.getStats.mockResolvedValue(sample);
    await vi.advanceTimersByTimeAsync(low ? 2000 : 0);
    expect(videoSender.getParameters().degradationPreference).toBe("balanced");
    const startup = trace.mock.calls.filter(([, event]) => event === "screen-startup");
    expect(startup.map(([, , details]) => details)).toMatchObject(low
      ? [{ reason: "low-target" }, { reason: "deadline" }] : [{ reason: "release" }]);
    const { slot } = startup[0]![2] as { slot: number };
    const exported = JSON.parse(await browserDiagnostics.exportBrowserDebug());
    const progress = exported.state.find((e: { event: string }) => e.event === "screen-progress")?.details.samples ?? [];
    expect(progress.some((s: { slot: number }) => s.slot === slot)).toBe(false);
  } finally {
    transport.close();
    pool.dispose();
  }
});

test.each(["pause", "replacement"] as const)("a low H264 target after five frames respects a source %s", async change => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness([h264]);
  const first = makeVideoTrack("first"), audio = makeAudioTrack();
  const { transport, videoSender } = createPeer(first, audio, { pooled: false });
  const trace = vi.spyOn(browserDiagnostics, "debugEvent");
  const stats = videoSender.getStats.getMockImplementation()!;
  videoSender.getStats.mockImplementation(async () => {
    const report = await stats();
    Object.assign(report.get("video"), { frameWidth: 640, frameHeight: 360, targetBitrate: 228_333 });
    return report;
  });
  const preference = () => videoSender.getParameters().degradationPreference;
  const update = async (video: MediaStreamTrack, paused: boolean) => {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused }]]));
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    await vi.advanceTimersByTimeAsync(0);
    videoSender.framesEncoded = 5;
    await vi.advanceTimersByTimeAsync(500);
    expect(preference()).toBe("maintain-resolution");
    if (change === "pause") {
      await update(first, true);
      videoSender.getStats.mockClear();
      await vi.advanceTimersByTimeAsync(2500);
      expect(videoSender.getStats).not.toHaveBeenCalled();
      await update(first, false);
    } else {
      await update(makeVideoTrack("second"), false);
      videoSender.framesEncoded = 9;
      await vi.advanceTimersByTimeAsync(2000);
      // The old deadline passes while the replacement has only four frames.
      expect(trace.mock.calls.filter(([, event]) => event === "screen-startup")).toHaveLength(1);
      expect(preference()).toBe("maintain-resolution");
      videoSender.framesEncoded = 10;
      await vi.advanceTimersByTimeAsync(500 + 1999);
      expect(preference()).toBe("maintain-resolution");
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(preference()).toBe("balanced");
    const rows = trace.mock.calls.filter(([, event]) => event === "screen-startup");
    expect(rows).toHaveLength(change === "pause" ? 2 : 3);
    expect(rows.at(-1)?.[2]).toMatchObject({ reason: "deadline" });
  } finally {
    transport.close();
    pool.dispose();
  }
});

test.each(["continues", "resets"] as const)("replacement counts only the new source's frames when the RTP counter %s", async counter => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const audio = makeAudioTrack();
  const { transport, videoSender } = createPeer(makeVideoTrack("first"), audio, { pooled: false });
  try {
    await vi.advanceTimersByTimeAsync(0);
    videoSender.framesEncoded = 100;
    await vi.advanceTimersByTimeAsync(500);
    const replace = videoSender.replaceTrack.getMockImplementation()!;
    videoSender.replaceTrack.mockImplementationOnce(async next => {
      // A final frame of the old source finishes while the replacement is in flight.
      videoSender.framesEncoded++;
      await replace(next);
    });
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([makeVideoTrack("second"), audio]), profile }]]));
    await vi.advanceTimersByTimeAsync(0);
    if (counter === "resets") videoSender.framesEncoded = 0;
    for (let frame = 1; frame <= 5; frame++) {
      videoSender.framesEncoded++;
      await vi.advanceTimersByTimeAsync(1000);
      expect(videoSender.getParameters().degradationPreference).toBe(frame < 5 ? "maintain-resolution" : "balanced");
    }
  } finally {
    transport.close();
    pool.dispose();
  }
});

test.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])("an invalid frame count (%s) cannot reset or advance replacement progress", async invalid => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const audio = makeAudioTrack();
  const { transport, videoSender } = createPeer(makeVideoTrack("first"), audio, { pooled: false });
  try {
    await vi.advanceTimersByTimeAsync(0);
    videoSender.framesEncoded = 100;
    await vi.advanceTimersByTimeAsync(500);
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([makeVideoTrack("second"), audio]), profile }]]));
    await vi.advanceTimersByTimeAsync(0);
    for (const count of [invalid, 100, 104, 105]) {
      videoSender.framesEncoded = count;
      await vi.advanceTimersByTimeAsync(500);
      expect(videoSender.getParameters().degradationPreference).toBe(count === 105 ? "balanced" : "maintain-resolution");
    }
  } finally {
    transport.close();
    pool.dispose();
  }
});

test.each(["pause", "close", "replace"] as const)("a baseline that returns after %s cannot start another sender read", async action => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const audio = makeAudioTrack(), second = makeVideoTrack("second");
  const { transport, videoSender } = createPeer(makeVideoTrack("first"), audio, { pooled: false });
  const update = (video: MediaStreamTrack, paused = false) => transport.setOutgoing(new Map([
    ["screen", { kind: "screen", stream: new MediaStream([video, audio]), profile, paused }],
  ]));
  try {
    await vi.advanceTimersByTimeAsync(0);
    videoSender.framesEncoded = 100;
    await vi.advanceTimersByTimeAsync(500);
    let finish!: (report: RTCStatsReport) => void;
    videoSender.getStats.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    update(second);
    await vi.advanceTimersByTimeAsync(500);
    if (action === "close") transport.close();
    else update(action === "pause" ? second : makeVideoTrack("third"), action === "pause");
    await vi.advanceTimersByTimeAsync(0);
    videoSender.getStats.mockClear();
    finish(new Map([["video", { type: "outbound-rtp", kind: "video", framesEncoded: 1 }]]) as unknown as RTCStatsReport);
    await vi.advanceTimersByTimeAsync(0);
    expect(videoSender.getStats).not.toHaveBeenCalled();
  } finally {
    transport.close();
    pool.dispose();
  }
});

test("a late frame baseline cannot delay or finish a newer replacement", async () => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const audio = makeAudioTrack();
  const { transport, videoSender } = createPeer(makeVideoTrack("first"), audio, { pooled: false });
  const replace = (name: string) => transport.setOutgoing(new Map([["screen",
    { kind: "screen", stream: new MediaStream([makeVideoTrack(name), audio]), profile }]]));
  try {
    await vi.advanceTimersByTimeAsync(0);
    let release!: (report: RTCStatsReport) => void;
    const lifetime = transport.outgoingRateSenders("screen").find(entry => entry.source.kind === "video")!.lifetime;
    const listeners = getEventListeners(lifetime, "abort").length;
    videoSender.getStats.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    replace("second");
    await vi.advanceTimersByTimeAsync(500);
    videoSender.framesEncoded = 100;
    replace("third");
    await vi.advanceTimersByTimeAsync(0);
    expect(videoSender.replaceTrack).toHaveBeenCalledTimes(2);
    expect(getEventListeners(lifetime, "abort")).toHaveLength(listeners);
    release(new Map([["video", { type: "outbound-rtp", kind: "video", framesEncoded: 10 }]]) as unknown as RTCStatsReport);
    videoSender.framesEncoded = 104;
    await vi.advanceTimersByTimeAsync(500);
    expect(videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    videoSender.framesEncoded++;
    await vi.advanceTimersByTimeAsync(500);
    expect(videoSender.getParameters().degradationPreference).toBe("balanced");
  } finally {
    transport.close();
    pool.dispose();
  }
});

test.each(["baseline", "observation", "both"] as const)("startup bounds outstanding frame reads and recovers a stalled %s", async stalled => {
  const { pool, profile, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const audio = makeAudioTrack();
  const { transport, videoSender } = createPeer(makeVideoTrack("first"), audio, { pooled: false });
  try {
    await vi.advanceTimersByTimeAsync(0);
    videoSender.framesEncoded = 100;
    await vi.advanceTimersByTimeAsync(500);
    videoSender.getStats.mockClear();
    let release!: (report: RTCStatsReport) => void;
    const late = new Promise<RTCStatsReport>(resolve => { release = resolve; });
    if (stalled !== "observation") videoSender.getStats.mockReturnValueOnce(late);
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([makeVideoTrack("second"), audio]), profile }]]));
    await vi.advanceTimersByTimeAsync(0);
    if (stalled === "observation") videoSender.getStats.mockReturnValueOnce(late);
    if (stalled === "both") videoSender.getStats.mockReturnValueOnce(new Promise<RTCStatsReport>(() => {}));
    await vi.advanceTimersByTimeAsync(5000);
    if (stalled === "both") {
      expect(videoSender.getStats).toHaveBeenCalledTimes(2);
      release(new Map() as RTCStatsReport);
      await vi.advanceTimersByTimeAsync(500);
    }
    videoSender.framesEncoded = 104;
    await vi.advanceTimersByTimeAsync(500);
    if (stalled !== "both") release(new Map([["video", { type: "outbound-rtp", kind: "video", framesEncoded: 1 }]]) as unknown as RTCStatsReport);
    await vi.advanceTimersByTimeAsync(500);
    expect(videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    videoSender.framesEncoded++;
    await vi.advanceTimersByTimeAsync(500);
    expect(videoSender.getParameters().degradationPreference).toBe("balanced");
  } finally {
    transport.close();
    pool.dispose();
  }
});

test("raw-starting pooled senders preserve five-frame startup protection on initial send, ordinary-to-ordinary and carrier-to-ordinary replacement, and keep startup across audio-only updates", async () => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const firstVideo = makeVideoTrack("first"), audio = makeAudioTrack("audio-1");
  const peerA = createPeer(firstVideo, audio);
  let peerB: ReturnType<typeof createPeer> | undefined;
  try {
    const trace = vi.spyOn(browserDiagnostics, "debugEvent");
    // 1. Initial solo raw send holds maintain-resolution until 5 encoded frames.
    await vi.advanceTimersByTimeAsync(0);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 4;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("maintain-resolution");
    peerA.videoSender.framesEncoded = 5;
    await vi.advanceTimersByTimeAsync(500);
    expect(peerA.videoSender.getParameters().degradationPreference).toBe("balanced");

    // A solo sender registered with the pool is still encoding its own frames.
    expect(trace.mock.calls.filter(([, event]) => event === "screen-startup").map(([, , details]) => details))
      .toEqual([expect.objectContaining({ reason: "release", framesEncoded: 5, width: 1920, height: 1080 })]);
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
    await peerA.transport.configureVideo("screen", { ...profile, maxBitrate: 4_000_000 });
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

test("ordinary-to-carrier adoption applies carrier scale 1 after replaceTrack, recovers on the first 16x16 keyframe, and preserves ordinary scale on restore", async () => {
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
    expect(producer.requestKey).toHaveBeenCalledOnce();
    expect(peerA.videoSender.written.at(-1)?.timestamp).toBe(200);

    // Further clocks while waiting must not request another key.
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
      // An output that ended is reported on its own and does not refuse the edit for the others.
      const outcome = mode === "restore-failed"
        ? expect(editing).resolves.toBeUndefined()
        : expect(editing).rejects.toThrow("capture_quality_unsupported");
      await vi.advanceTimersByTimeAsync(1_000);
      await outcome;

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

test("a stale q scale after resize cannot become the next simulcast ratio", async () => {
  const { add, transport } = setup(true, { canReceiveVideoLayers: true });
  let size = { width: 960, height: 540 };
  const source = track("video");
  source.getSettings = () => size;
  source.clone = () => Object.assign(track("video"), { getSettings: source.getSettings });
  const profile = { resolution: { width: 1920, height: 1080 }, maxFramerate: 30, maxBitrate: 8_000_000 };
  try {
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([source]), profile }]]));
    const sender: RTCRtpSender = add.mock.results[0].value.sender;
    await transport.configureVideo("screen", profile);
    const apply = sender.setParameters.bind(sender);
    const writes = vi.spyOn(sender, "setParameters").mockImplementationOnce(async p => {
      const actual = structuredClone(p);
      actual.encodings[0].scaleResolutionDownBy = 2;
      await apply(actual);
    });
    size = { width: 3840, height: 2160 };
    transport.refreshScreenSize("screen");
    const layers = () => sender.getParameters().encodings.map((e: RTCRtpEncodingParameters) => [e.rid, e.scaleResolutionDownBy, e.maxBitrate]);
    await vi.waitFor(() => expect(layers()).toEqual([["q", 2, 2_000_000], ["h", 2, 8_000_000]]));
    transport.refreshScreenSize("screen");
    expect(writes).toHaveBeenCalledOnce();
    size = profile.resolution;
    transport.refreshScreenSize("screen");
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
    expect(layers()).toEqual([["q", 2, 2_000_000], ["h", 1, 8_000_000]]);
  } finally { transport.close(); }
});

test("a sound change between polls preserves the picture interval", async () => {
  const { add, transport } = setup();
  const picture = track("video");
  picture.clone = () => Object.assign(track("video"), { id: "picture" });
  const a = Object.assign(track("audio"), { id: "a" });
  const b = Object.assign(track("audio"), { id: "b" });
  const publish = (sound: MediaStreamTrack) =>
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([picture, sound]) }]]));
  const sample = (timestamp: number) => {
    const report = new Map<string, object>();
    for (const [kind, id] of [["video", "picture"], ["audio", "a"]] as const) {
      report.set(kind, { id: kind, type: "outbound-rtp", kind, timestamp, bytesSent: timestamp * 16, mediaSourceId: id });
      report.set(id, { id, type: "media-source", kind, trackIdentifier: id, timestamp });
    }
    return transport.outgoingMetrics(report as unknown as RTCStatsReport, new Set(["screen"]))[0]?.metrics;
  };
  try {
    publish(a);
    const sender = add.mock.results[1]!.value.sender;
    const progress = transport.senderProgress("screen");
    expect(progress).toBeDefined();
    expect(sample(1000)).toMatchObject({ bitrateKbps: null, audioBitrateKbps: null });
    publish(b);
    await vi.waitFor(() => expect(sender.track).toBe(b));
    publish(a);
    await vi.waitFor(() => expect(sender.track).toBe(a));
    expect(sample(2000)).toMatchObject({ bitrateKbps: 128, audioBitrateKbps: null });
    expect(sample(3000)).toMatchObject({ bitrateKbps: 128, audioBitrateKbps: 128 });
    expect(transport.senderProgress("screen")).toBe(progress);

    const replacement = track("video");
    replacement.clone = () => Object.assign(track("video"), { id: "replacement" });
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: new MediaStream([replacement, a]) }]]));
    await vi.waitFor(() => expect(add.mock.results[0]!.value.sender.track?.id).toBe("replacement"));
    expect(transport.senderProgress("screen")).toBeDefined();
    expect(transport.senderProgress("screen")).not.toBe(progress);
  } finally { transport.close(); }
});

test("producer failure during ordinary restoration requests a single recovery key", async () => {
  const { pool, profile, producers, makeFrame, makeVideoTrack, makeAudioTrack, createPeer } = livePoolTransportHarness();
  const video = makeVideoTrack("profile-return"), audio = makeAudioTrack("audio");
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
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    peerA.videoSender.replaceTrack.mockImplementationOnce(async next => { await hold; await realReplace(next); });
    const edit = peerA.transport.configureVideo("screen", { ...profile, maxFramerate: 60 });
    const rejected = expect(edit).rejects.toThrow("capture_quality_unsupported");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(peerA.videoSender.track?.getSettings().width).toBe(16);
    expect(peerA.videoSender.replaceTrack.mock.calls.at(-1)?.[0]?.getSettings().width).toBe(1920);
    peerA.videoSender.setParameters.mockClear();
    producer["onFailure"]();
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    const options = peerA.videoSender.setParameters.mock.calls.map(call => (call as unknown[])[1]).filter(Boolean);
    expect(peerA.videoSender.track?.getSettings().width).toBe(1920);
    expect(peerA.audioSender.track).toBe(audio);
    expect(peerA.outgoingFailed).not.toHaveBeenCalled();
    expect(options).toEqual([{ encodingOptions: [{ keyFrame: true }] }]);
  } finally { peerA.transport.close(); peerB.transport.close(); pool.dispose(); }
});

test("an ordinary source replacement reapplies a ceiling changed during replaceTrack", async () => {
  const { transport, add, profile, outgoingFailed } = sharedScreen();
  const update = (stream: MediaStream, width: number, fps: number) => transport.setOutgoing(new Map([["screen", {
    kind: "screen", stream, codec: automaticVideoCodecPreference("h264"),
    profile: { ...profile(fps), resolution: { width, height: width * 9 / 16 } },
  }]]));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    update(new MediaStream([track("video")]), 1280, 15);
    const sender = add.mock.results[0].value.sender;
    const original = track("video"), copy = track("video"), source = new MediaStream([original]);
    original.clone = () => copy;
    const attach = vi.spyOn(sender, "replaceTrack").mockImplementation(async next => {
      await pending;
      sender.track = next;
    });
    update(source, 1280, 15);
    await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
    update(source, 1920, 30);
    release();
    await vi.waitFor(() => expect(sender.getParameters().encodings[0]?.maxFramerate).toBe(30));
    expect(sender.track).toBe(copy);
    expect(copy.applyConstraints).toHaveBeenLastCalledWith(expect.objectContaining({
      width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30, max: 30 },
    }));
    expect(original.applyConstraints).not.toHaveBeenCalled();
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { release(); transport.close(); }
});

test.each(["replaceTrack", "setParameters"] as const)("a pending pool return retains the ceiling applied to its clone during %s", async phase => {
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  const carrier = track("video");
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({}), captureStream: () => ({ getVideoTracks: () => [carrier] }) }) });
  let configure!: () => Promise<boolean>, pooled = false;
  const create: BrowserEncodingPool["create"] = (_source, _sender, _pc, _profile, _output, change) => {
    configure = change;
    return { changeCodec: apply => apply(), updateProfile: async () => {}, carrierScale: () => pooled ? 1 : undefined,
      setPaused() {}, metrics: value => value, limited: () => undefined, forgetLimitation() {}, dispose() {} };
  };
  const { transport, add, publish, source } = sharedScreen(undefined, { create } as unknown as BrowserEncodingPool);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    publish(undefined, 15);
    const sender = add.mock.results[0].value.sender;
    pooled = true;
    expect(await configure()).toBe(true);
    expect(sender.track).toBe(carrier);
    const copy = track("video");
    source.getVideoTracks()[0].clone = () => copy;
    const write = sender.setParameters.bind(sender);
    const attach = phase === "replaceTrack"
      ? vi.spyOn(sender, "replaceTrack").mockImplementation(async track => { await pending; sender.track = track; })
      : vi.spyOn(sender, "setParameters").mockImplementationOnce(async params => { await pending; await write(params); });
    pooled = false;
    const restored = configure();
    await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
    publish(undefined, 30);
    release();
    expect(await restored).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(copy.applyConstraints).toHaveBeenLastCalledWith(expect.objectContaining({ frameRate: { ideal: 30, max: 30 } }));
  } finally { release(); transport.close(); }
});
