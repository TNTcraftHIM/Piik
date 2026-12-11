import * as browserDiagnostics from "../src/client/lib/debug";
import { afterEach, expect, test, vi } from "vitest";
import type { ChannelSignal, PictureSignal } from "../src/client/channel/protocol";
import { ChannelTransport } from "../src/client/channel/transport";
import * as encodingOutput from "../src/client/media/browser-encoding-output";
import type { BrowserEncodingPool, BrowserPooledSender } from "../src/client/media/browser-encoding-pool";
import { videoQualitySettingsEqual, type VideoSenderProfile } from "../src/client/media/quality";
import { automaticVideoCodecPreference, BETTER_VIDEO_CODECS, manualVideoCodecPreference, type BrowserVideoCodecPreference } from "../src/client/webrtc/video-codec";
import { preferredVideoCodecForTrack } from "../src/client/webrtc/video-codec-preflight";
import { SCREEN_PREPARE_MS } from "../src/shared/core-limits";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function track(kind: "audio" | "video"): MediaStreamTrack {
  return { kind, readyState: "live", clone: () => track(kind), stop: vi.fn(), getSettings: () => ({}) } as unknown as MediaStreamTrack;
}

/** A connection that negotiates what it is asked: a sender reads back its encodings and every codec the page knows. */
function setup(offers = false, viewer: Partial<ConstructorParameters<typeof ChannelTransport>[0]> = {}) {
  vi.stubGlobal("MediaStream", class {
    readonly id = crypto.randomUUID();
    constructor(private tracks: MediaStreamTrack[] = []) {}
    getTracks() { return [...this.tracks]; }
    getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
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
      currentDirection: init.direction as RTCRtpTransceiverDirection | undefined, setCodecPreferences: vi.fn(),
      stop: vi.fn(() => { transceiver.currentDirection = "stopped"; transceiver.sender.track = null; }),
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
    async setRemoteDescription() {}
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
      kind: "screen", stream: new MediaStream([track("video")]), codec: { primary: "h264", vp8Fallback: false, automatic: false, better: [] },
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
      expect(await transport.configureVideoCodec("screen", "h264", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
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

/** A screen with its sound, shared under the automatic choice, and what drives its pair. A receiver that takes layers is Native. */
function sharedScreen(codecs: RTCRtpCodec[] = [vp8, h264, av1], videoPool?: BrowserEncodingPool, canReceiveVideoLayers = false) {
  const context = setup(true, { videoPool, canReceiveVideoLayers }), { send, transport } = context;
  knows(...codecs);
  const source = new MediaStream([track("video"), track("audio")]);
  source.getVideoTracks()[0].getSettings = () => ({ width: 1280, height: 720, frameRate: 48 });
  /** null: the viewer is not on the flow, or its sharer fixed the format. */
  const profile = (maxFramerate = 30) => ({ resolution: { width: 1920, height: 1080 }, maxFramerate, maxBitrate: 4_000_000, degradationPreference: "maintain-resolution" as const });
  const publish = (better: "offer" | "hold" | null = "offer", codec = automaticVideoCodecPreference("h264"), maxFramerate = 30) => transport.setOutgoing(new Map([["screen", {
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
  const context = sharedScreen(codecs), { add, publish, offer, answer } = context;
  publish("offer", codec);
  answer(await offer());
  await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
  const offered = await offer();
  return { ...context, offered, picture: offered.picture!, candidate: add.mock.results[2].value,
    flow: { flowId: "screen", streamId: add.mock.calls[0][1].streams![0].id }, better: { flowId: "screen", streamId: add.mock.calls[2][1].streams![0].id } };
}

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

test("a screen moved to AV1 and then set to a manual family returns to AV1 through a new trial", async () => {
  const { add, send, transport, publish, offer, answer, offered, picture, candidate } = await offeredPicture();
  const chosen = () => candidate.sender.getParameters().encodings[0].codec;
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    answer(send.mock.lastCall![0]);

    // The automatic choice leaves the picture its viewer proved where it is.
    expect(await transport.configureVideoCodec("screen", "h264", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
    expect(chosen()).toEqual(av1);

    publish(null, { primary: "h264", vp8Fallback: false, automatic: false, better: [] });
    expect(await transport.configureVideoCodec("screen", "h264")).toEqual(["applied"]);
    expect(chosen()).toEqual(h264);

    // The automatic choice does not change this sender back in place: the viewer proves the better picture again.
    publish();
    expect(await transport.configureVideoCodec("screen", "h264", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
    expect(chosen()).toEqual(h264);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    const again = await offer();
    expect(again.picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });

    // A choice made during that trial reaches the flow's sender and leaves the candidate alone.
    expect(await transport.configureVideoCodec("screen", "h264", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
  } finally { transport.close(); }
});

test("a sharer's chosen better format is the only one offered, though the sender makes H265 too", async () => {
  const { add, transport, candidate } = await offeredPicture([vp8, h264, av1, h265], automaticVideoCodecPreference("h264", "av1"));
  try {
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: av1 })]);
    expect(candidate.setCodecPreferences).toHaveBeenCalledWith([av1, h264, vp8]);
  } finally { transport.close(); }
});

test("a sender that makes H265 offers it first, and AV1 once the viewer's answer leaves H265 out", async () => {
  const { add, transport, offer, answer, offered, picture, candidate } = await offeredPicture([vp8, h264, av1, h265]);
  try {
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265 })]);
    expect(candidate.setCodecPreferences).toHaveBeenCalledWith([h265, h264, vp8]);

    // The viewer took the candidate's media section and negotiated no H265 in it.
    knows(vp8, h264, av1);
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.stop).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    expect(add.mock.calls[3][1].sendEncodings).toEqual([expect.objectContaining({ codec: av1 })]);
    // One offer withdraws the first candidate and carries the next.
    const next = await offer();
    expect(next.picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });

    // AV1 is the last family: once the viewer has judged it too, the screen stays as it is.
    answer(next);
    await vi.waitFor(() => expect(add.mock.results[3].value.stop).toHaveBeenCalledOnce());
    answer(await offer());
    expect((await offer()).picture).toBeUndefined();
    expect(add).toHaveBeenCalledTimes(4);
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
  const { add, transport, publish, offer, answer } = sharedScreen([h264, vp8, h265, av1], { create, dispose() {} } as unknown as BrowserEncodingPool);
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
      encoderReport: () => undefined, setPaused() {}, metrics: value => value, limited: () => undefined, dispose() {} } satisfies BrowserPooledSender;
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
    return { changeCodec: apply => apply(), carrierScale: () => undefined, encoderReport: () => undefined, setPaused() {}, metrics: value => value, limited: () => undefined,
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

// The viewer's proof says it can show a better picture. Whether this side can go on encoding it shows afterwards,
// in the sender's own report: the SDK reduces a picture for load and restores it when the load has gone.
test.each([
  ["through the whole run returns to the floor's family in place, and the next family is offered", true, h264],
  ["through the whole run returns to the floor's other family where its section negotiated only that", true, vp8],
  ["and then restored by the SDK stays where it is", false, h265],
] as const)("a better picture held down for its encoder's load %s", async (_, unbroken, ends) => {
  vi.useFakeTimers();
  const { add, send, transport, answer, offered, picture, candidate } = await offeredPicture([vp8, h264, h265, av1]);
  // The encoder's report: the reason it gives now, and the seconds it has spent under each since it began.
  let reason: "cpu" | "none" = "cpu", read = Date.now();
  const spent = { none: 0, bandwidth: 0, cpu: 0, other: 0 };
  candidate.sender.getStats = async () => {
    spent[reason] += (Date.now() - read) / 1000;
    read = Date.now();
    return new Map([["picture", { id: "picture", type: "outbound-rtp", kind: "video", timestamp: read,
      qualityLimitationReason: reason, qualityLimitationDurations: { ...spent } }]]);
  };
  const family = () => candidate.sender.getParameters().encodings[0].codec;
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    answer(send.mock.lastCall![0]);
    expect(family()).toEqual(h265);
    if (ends === vp8) knows(vp8, h265, av1);

    await vi.advanceTimersByTimeAsync(20_000);
    if (!unbroken) {
      reason = "none";
      await vi.advanceTimersByTimeAsync(2_000);
      reason = "cpu";
    }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(family()).toEqual(h265);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(family()).toEqual(ends);
    // The floor's family is one the sender negotiated beside the better picture, so the section stays.
    expect(candidate.stop).not.toHaveBeenCalled();
    if (ends === h264) {
      await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
      expect(add.mock.calls[3][1].sendEncodings![0]).toMatchObject({ codec: av1 });
    } else expect(add).toHaveBeenCalledTimes(3);
  } finally { transport.close(); }
});

// A sender the pool encodes for sends a producer's frames, so the load is the producer's and its report is the one read.
// Where no producer vouches for the member the sender's own report is the carrier's, and another producer's run is its own.
test("a better picture a pool's producer encodes returns on that producer's report, through the pool", async () => {
  vi.useFakeTimers();
  vi.spyOn(encodingOutput, "supportsBrowserEncoding").mockReturnValue(true);
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({}), captureStream: () => ({ getVideoTracks: () => [track("video")] }) }) });
  const began = Date.now(), changed = vi.fn((apply: () => Promise<unknown>, _family: string) => apply());
  // The producer that supplies the member now. Each has been held down for load since the pool began.
  let producer: object | null = {};
  const create = vi.fn(() => ({ changeCodec: changed, updateProfile: async () => {}, carrierScale: () => undefined,
    encoderReport: () => producer && { producer, report: new Map([["producer", { id: "producer", type: "outbound-rtp", kind: "video", timestamp: Date.now(),
      qualityLimitationReason: "cpu", qualityLimitationDurations: { none: 0, bandwidth: 0, cpu: (Date.now() - began) / 1000, other: 0 } }]]) },
    setPaused() {}, metrics: (value: unknown) => value, limited: () => undefined, dispose() {} }));
  const { add, send, transport, publish, offer, answer } = sharedScreen(undefined, { create, dispose() {} } as unknown as BrowserEncodingPool);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    const candidate = add.mock.results[2].value, offered = await offer();
    // The sender's own report would say nothing of the producer.
    candidate.sender.getStats = vi.fn(async () => new Map());
    answer(offered, { ...offered.picture!, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...offered.picture!, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    const family = () => candidate.sender.getParameters().encodings[0].codec;
    await vi.advanceTimersByTimeAsync(30_000);
    // A replacement or a pending selection leaves no producer to vouch, and the next producer starts its own run.
    producer = null;
    await vi.advanceTimersByTimeAsync(4_000);
    producer = {};
    await vi.advanceTimersByTimeAsync(30_000);
    expect(family()).toEqual(av1);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(family()).toEqual(h264);
    expect(changed).toHaveBeenCalledWith(expect.any(Function), "h264");
    expect(candidate.sender.getStats).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("editing another screen keeps the active picture trial and its source audio", async () => {
  const { add, transport, answer, offered, picture, candidate, source, profile } = await offeredPicture([h264, vp8, h265, av1]);
  const second = new MediaStream([track("video")]);
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const audio = add.mock.results[1].value.sender.track;
    transport.setOutgoing(new Map([
      ["screen", { kind: "screen", stream: source, codec: automaticVideoCodecPreference("h264"), better: "offer", profile: profile() }],
      ["other", { kind: "screen", stream: second, codec: automaticVideoCodecPreference("h264"), better: "hold", profile: profile() }],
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
    await vi.waitFor(() => expect(add.mock.results[2].value.stop).toHaveBeenCalledOnce());
    publish();
    expect(await transport.configureVideoCodec("screen", "h264", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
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
    await vi.waitFor(() => expect(add.mock.results[2].value.stop).toHaveBeenCalledOnce());
    pc.createOffer = make;
    const sent = send.mock.calls.length;
    // Other settings are judged anew.
    publish("offer", undefined, 60);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    expect(send.mock.lastCall![0].picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });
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

test.each([["AV1", av1], ["HEVC", h265]] as const)("quality windows follow the selected picture and start fresh when %s replaces its floor", async (_, codec) => {
  const { add, transport, answer, offered, picture, candidate } = await offeredPicture([h264, vp8, codec]);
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

test.each(["replace source", "manual edit", "pause"] as const)(
  "late CPU report does not override %s", async operation => {
    vi.useFakeTimers();
    const { transport, source, profile, send, answer, offered, picture, candidate } =
      await offeredPicture([vp8, h264, h265, av1]);
    const returned = vi.spyOn(browserDiagnostics, "debugEvent");
    const began = Date.now();
    let hold = false, release: (() => void) | undefined;
    candidate.sender.getStats = async () => {
      const at = Date.now();
      const report = new Map([["picture", { id: "picture", type: "outbound-rtp", kind: "video", timestamp: at,
        qualityLimitationReason: "cpu", qualityLimitationDurations: { none: 0, bandwidth: 0, cpu: (at - began) / 1000, other: 0 } }]]);
      if (hold) await new Promise<void>(resolve => { release = resolve; });
      return report;
    };
    try {
      answer(offered, { ...picture, state: "accepted" });
      await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
      const sent = send.mock.calls.length;
      transport.signal({ picture: { ...picture, state: "presented" } });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
      answer(send.mock.lastCall![0]);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(candidate.sender.getParameters().encodings[0].codec).toEqual(h265);
      hold = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(release).toBeTypeOf("function");
      if (operation === "manual edit") {
        transport.setOutgoing(new Map([["screen", { kind: "screen", stream: source, profile: profile(),
          codec: { primary: "vp8", vp8Fallback: false, automatic: false, better: [] } }]]));
        await transport.configureVideoCodec("screen", "vp8");
        expect(candidate.sender.getParameters().encodings[0].codec).toEqual(vp8);
      } else {
        const stream = operation === "replace source" ? new MediaStream(source.getTracks().map(t => t.kind === "video" ? track("video") : t)) : source;
        transport.setOutgoing(new Map([["screen", { kind: "screen", stream, profile: profile(),
          codec: automaticVideoCodecPreference("h264"), better: "offer", paused: operation === "pause" }]]));
        await vi.advanceTimersByTimeAsync(0);
      }
      returned.mockClear();
      release!();
      await vi.advanceTimersByTimeAsync(0);
      expect(returned.mock.calls.filter(([scope, event]) => scope === "webrtc" && event === "picture-returned")).toHaveLength(0);
      expect(candidate.sender.getParameters().encodings[0].codec).toEqual(operation === "manual edit" ? vp8 : h265);
    } finally { transport.close(); }
  });

// The change waits its turn in the sender's queue, so what it was decided on is asked again where it is made.
test("a return decided on before a pause is not made after it", async () => {
  vi.useFakeTimers();
  const { add, transport, source, profile, send, answer, offered, picture, candidate } = await offeredPicture([vp8, h264, h265, av1]);
  const began = Date.now();
  candidate.sender.getStats = async () => new Map([["picture", { id: "picture", type: "outbound-rtp", kind: "video", timestamp: Date.now(),
    qualityLimitationReason: "cpu", qualityLimitationDurations: { none: 0, bandwidth: 0, cpu: (Date.now() - began) / 1000, other: 0 } }]]);
  try {
    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    answer(send.mock.lastCall![0]);
    await vi.advanceTimersByTimeAsync(40_000);
    // Another sender's operation holds the queue while the run completes.
    const audio = add.mock.results[1].value.sender;
    let release: (() => void) | undefined;
    audio.getParameters = () => ({ encodings: [{}], codecs: [] });
    audio.setParameters = () => new Promise<void>(resolve => { release = resolve; });
    const edit = transport.configureAudio("screen", 96_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(release).toBeTypeOf("function");
    transport.setOutgoing(new Map([["screen", { kind: "screen", stream: source, profile: profile(),
      codec: automaticVideoCodecPreference("h264"), better: "offer", paused: true }]]));
    release!();
    await edit;
    await vi.advanceTimersByTimeAsync(0);
    expect(candidate.sender.getParameters().encodings[0].codec).toEqual(h265);
  } finally { transport.close(); }
});

/** A screen sent to a Native receiver by a sender that makes both better families, with the supplies declared beside its floor. */
function suppliedScreen() {
  const context = sharedScreen([vp8, h264, av1, h265], undefined, true), { add, publish } = context;
  publish("hold");
  const [floor, , hevc, film] = add.mock.results.map(result => result.value);
  const stream = (call: number) => ({ flowId: "screen", streamId: add.mock.calls[call][1].streams![0].id });
  return { ...context, floor, hevc, film, flow: stream(0), supplies: [{ ...stream(2), family: "h265" }, { ...stream(3), family: "av1" }] };
}

// A Native receiver forwards a screen to a page of its own and proves a better picture there, so this side offers it no
// trial. It declares what it could send, and the receiver asks for one by the direction of that section.
test("a Native receiver is declared each better picture in the sender's order, and one sends once it is asked for", async () => {
  const { add, transport, offer, answer, hevc, film, flow, supplies } = suppliedScreen();
  try {
    expect(add.mock.calls.slice(2)).toEqual([h265, av1].map(codec =>
      ["video", expect.objectContaining({ direction: "sendonly", sendEncodings: [expect.objectContaining({ codec, maxBitrate: 4_000_000 })] })]));
    expect(hevc.setCodecPreferences).toHaveBeenCalledWith([h265]);
    expect(film.setCodecPreferences).toHaveBeenCalledWith([av1]);

    // The receiver's answer declines what it has not asked for.
    hevc.currentDirection = film.currentDirection = "inactive";
    const declared = await offer();
    expect(declared.tracks).toEqual([flow, ...supplies]);
    expect(declared.picture).toBeUndefined();
    answer(declared);
    transport.signal({ exchangeId: "unasked", description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(transport.pc.localDescription?.type).toBe("answer"));
    expect([hevc.sender.track, film.sender.track]).toEqual([null, null]);
    // What it has not asked for sends nothing, so the flow's rate is its floor's and its sound's.
    expect(transport.outgoingRateSenders("screen")).toHaveLength(2);

    // It asks for one by its own offer, and the answer to that starts the one it asked for.
    film.currentDirection = "sendonly";
    transport.signal({ exchangeId: "asked", description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(film.sender.track).not.toBeNull());
    expect(hevc.sender.track).toBeNull();
    expect(transport.outgoingRateSenders("screen").map(({ sender }) => sender)).toContain(film.sender);
    expect(add).toHaveBeenCalledTimes(4);
    // The flow's format is its floor's to change: a supply keeps the family it declared and is not asked.
    expect(await transport.configureVideoCodec("screen", "vp8", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
  } finally { transport.close(); }
});

test("a supply the receiver's answer rejects is withdrawn alone and not declared again, and a fixed format withdraws the rest", async () => {
  const { add, send, outgoingFailed, transport, publish, offer, answer, floor, hevc, film, flow, supplies } = suppliedScreen();
  try {
    hevc.currentDirection = "stopped";
    film.currentDirection = "inactive";
    const sent = send.mock.calls.length;
    answer(await offer());
    // The flow names one stream fewer, so this side offers again by itself.
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 2));
    const next: ChannelSignal = send.mock.lastCall![0];
    expect(next.tracks).toEqual([flow, supplies[1]]);
    expect(hevc.stop).toHaveBeenCalledOnce();
    answer(next);
    publish("hold");
    expect(add).toHaveBeenCalledTimes(4);
    expect([floor.stop, film.stop, outgoingFailed].map(spy => spy.mock.calls.length)).toEqual([0, 0, 0]);

    publish(null, manualVideoCodecPreference("h264"));
    expect(film.stop).toHaveBeenCalledOnce();
    expect((await offer()).tracks).toEqual([flow]);
    expect(floor.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

// A supply has no floor family to take in place: the page's load rule withdraws its declaration instead.
test("a loaded supply withdraws its declaration after an unrelated local offer fails", async () => {
  vi.useFakeTimers();
  const { add, send, warning, transport, offer, answer, hevc, film, flow, supplies } = suppliedScreen();
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  let read = Date.now();
  const spent = { none: 0, bandwidth: 0, cpu: 0, other: 0 };
  film.sender.getStats = async () => {
    spent.cpu += (Date.now() - read) / 1000;
    read = Date.now();
    return new Map([["picture", { id: "picture", type: "outbound-rtp", kind: "video", timestamp: read,
      qualityLimitationReason: "cpu", qualityLimitationDurations: { ...spent } }]]);
  };
  try {
    // The receiver asked for AV1 and left H265.
    hevc.currentDirection = "inactive";
    answer(await offer());
    await vi.waitFor(() => expect(film.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    const failure = new DOMException("local offer refused", "OperationError");
    pc.createOffer = vi.fn(pc.createOffer).mockRejectedValueOnce(failure);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("webrtc", "local-offer-failed", failure,
      expect.objectContaining({ flows: [] })));
    await vi.advanceTimersByTimeAsync(38_000);
    expect(film.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(film.stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    expect(send.mock.lastCall![0].tracks).toEqual([flow, supplies[0]]);
    expect(add).toHaveBeenCalledTimes(4);
    expect(hevc.stop).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

// After a local offer that failed, the connection's own request for one is not heard: what the review changes asks.
test("supplies declared or withdrawn after a failed local offer are offered, and an unchanged refresh offers nothing", async () => {
  const { add, send, outgoingFailed, transport, publish, offer, answer } = sharedScreen([vp8, h264, av1, h265], undefined, true);
  const pc = transport.pc as unknown as { createOffer(): Promise<RTCSessionDescriptionInit> };
  const stream = (call: number) => ({ flowId: "screen", streamId: add.mock.calls[call][1].streams![0].id });
  const make = pc.createOffer;
  const refuse = () => pc.createOffer = vi.fn(async () => { throw new DOMException("local offer refused", "OperationError"); });
  const settled = async () => expect(await transport.configureVideoCodec("screen", "h264", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
  try {
    // The flow is confirmed before its viewer goes on with it, so the offer that declares the supplies can fail alone.
    publish(null);
    answer(await offer());
    publish("hold");
    expect(add).toHaveBeenCalledTimes(4);
    const firstRefusal = refuse();
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(add.mock.results.slice(2).map(result => result.value.stop.mock.calls.length)).toEqual([1, 1]));
    const sent = send.mock.calls.length;

    // The same source at the same settings is judged: nothing is declared and nothing offered.
    publish("hold");
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await settled();
    expect(firstRefusal).toHaveBeenCalledOnce();
    pc.createOffer = make;
    expect(add).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenCalledTimes(sent);

    // Other settings are judged anew, and their declarations go out without the connection asking.
    publish("hold", undefined, 60);
    expect(add).toHaveBeenCalledTimes(6);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    const declared: ChannelSignal = send.mock.lastCall![0];
    expect(declared.tracks).toEqual([stream(0), { ...stream(4), family: "h265" }, { ...stream(5), family: "av1" }]);
    const [hevc, film] = add.mock.results.slice(4).map(result => result.value);
    hevc.currentDirection = film.currentDirection = "inactive";
    answer(declared);

    // An offer that fails with nothing new of theirs leaves them declared, and a fixed format withdraws them aloud.
    const refused = refuse();
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(refused).toHaveBeenCalled());
    await settled();
    pc.createOffer = make;
    expect([hevc.stop, film.stop].map(spy => spy.mock.calls.length)).toEqual([0, 0]);
    publish(null, manualVideoCodecPreference("h264"));
    expect([hevc.stop, film.stop].map(spy => spy.mock.calls.length)).toEqual([1, 1]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 2));
    expect(send.mock.lastCall![0].tracks).toEqual([stream(0)]);
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

// A supply its receiver gives up keeps its sender and its track and sends nothing: it has no rate, and no load to read.
test("a supply its receiver gives up is left out of the flow's rate and unread, and both go on when it is asked for again", async () => {
  vi.useFakeTimers();
  const { send, transport, offer, answer, hevc, film } = suppliedScreen();
  let read = Date.now();
  const spent = { none: 0, bandwidth: 0, cpu: 0, other: 0 };
  const stats = film.sender.getStats = vi.fn(async () => {
    spent.cpu += (Date.now() - read) / 1000;
    read = Date.now();
    return new Map([["picture", { id: "picture", type: "outbound-rtp", kind: "video", timestamp: read,
      qualityLimitationReason: "cpu", qualityLimitationDurations: { ...spent } }]]);
  });
  /** The receiver's own offer, which says by the section's direction whether it takes the supply. */
  const ask = async (exchangeId: string, direction: "sendonly" | "inactive") => {
    film.currentDirection = direction;
    transport.signal({ exchangeId, description: { type: "offer", sdp: "offer" }, tracks: [] });
    await vi.waitFor(() => expect(send.mock.lastCall![0]).toMatchObject({ exchangeId, description: { type: "answer" } }));
  };
  const rated = () => transport.outgoingRateSenders("screen").map(({ sender }) => sender);
  try {
    hevc.currentDirection = "inactive";
    answer(await offer());
    await vi.waitFor(() => expect(film.sender.track).not.toBeNull());
    const picture = film.sender.track;
    await vi.advanceTimersByTimeAsync(30_000);

    await ask("left", "inactive");
    expect(rated()).toHaveLength(2);
    expect(rated()).not.toContain(film.sender);
    const reads = stats.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stats).toHaveBeenCalledTimes(reads);
    expect(film.stop).not.toHaveBeenCalled();

    // The same section and the same track. Its run of load begins again: the half minute before it left is not counted.
    await ask("back", "sendonly");
    expect(film.sender.track).toBe(picture);
    expect(rated()).toContain(film.sender);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(film.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(film.stop).toHaveBeenCalledOnce();
  } finally { transport.close(); }
});

test("sender Auto nomination filters all negotiated profiles and admits surviving smooth profiles", async () => {
  const h265Rejected = { mimeType: "video/H265", clockRate: 90_000, sdpFmtpLine: "profile-id=2" };
  const h265Smooth = { mimeType: "video/H265", clockRate: 90_000, sdpFmtpLine: "profile-id=1" };
  const encodingInfo = vi.fn(async ({ video }: MediaEncodingConfiguration) => ({
    supported: true,
    smooth: video?.contentType !== `${h265Rejected.mimeType}; ${h265Rejected.sdpFmtpLine}`,
    powerEfficient: false,
  }));
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  const { add, transport, publish, offer, answer } = sharedScreen([vp8, h264, h265Rejected, h265Smooth, av1]);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    // Rejected codecs[0] does not discard surviving codecs[1], and powerEfficient: false with smooth: true is accepted.
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265Smooth })]);
    expect(encodingInfo.mock.calls.map(([cfg]) => cfg.video?.contentType)).toEqual([
      `${h265Rejected.mimeType}; ${h265Rejected.sdpFmtpLine}`,
      `${h265Smooth.mimeType}; ${h265Smooth.sdpFmtpLine}`,
    ]);
  } finally { transport.close(); }
});

test("sender Auto supply declaration filters all negotiated profiles and skips only when none are smooth", async () => {
  const h265Rejected = { mimeType: "video/H265", clockRate: 90_000, sdpFmtpLine: "profile-id=2" };
  const h265Smooth = { mimeType: "video/H265", clockRate: 90_000, sdpFmtpLine: "profile-id=1" };
  const encodingInfo = vi.fn(async ({ video }: MediaEncodingConfiguration) => ({
    supported: true,
    smooth: video?.contentType === `${h265Smooth.mimeType}; ${h265Smooth.sdpFmtpLine}`,
    powerEfficient: false,
  }));
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  const { add, transport, publish, offer, answer } = sharedScreen([vp8, h264, h265Rejected, h265Smooth, av1], undefined, true);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265Smooth })]);
    expect(encodingInfo.mock.calls.map(([cfg]) => cfg.video?.contentType)).toEqual([
      `${h265Rejected.mimeType}; ${h265Rejected.sdpFmtpLine}`,
      `${h265Smooth.mimeType}; ${h265Smooth.sdpFmtpLine}`,
      av1.mimeType,
    ]);
  } finally { transport.close(); }
});

test("sender Auto nomination skips better codecs when MediaCapabilities reports smooth: false", async () => {
  const encodingInfo = vi.fn(async ({ video }: MediaEncodingConfiguration) => ({
    supported: true,
    smooth: video?.contentType === av1.mimeType,
    powerEfficient: false,
  }));
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  const { add, transport, publish, offer, answer } = sharedScreen([vp8, h264, h265, av1]);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: av1 })]);
    expect(encodingInfo.mock.calls.map(([cfg]) => cfg.video?.contentType)).toEqual([
      `${h265.mimeType}; ${h265.sdpFmtpLine}`,
      av1.mimeType,
    ]);
  } finally { transport.close(); }
});

test("sender Auto nomination stays on H264 when MediaCapabilities reports no smooth better encoder", async () => {
  const encodingInfo = vi.fn(async () => ({ supported: true, smooth: false, powerEfficient: true }));
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  const { add, transport, publish, offer, answer } = sharedScreen([vp8, h264, h265, av1]);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(encodingInfo).toHaveBeenCalledTimes(2));
    expect(await transport.configureVideoCodec("screen", "h264", BETTER_VIDEO_CODECS)).toEqual(["applied"]);
    expect(add).toHaveBeenCalledTimes(2);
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

test("sender Auto uses negotiated live proof when source settings are incomplete", async () => {
  const encodingInfo = vi.fn(async () => ({ supported: false, smooth: false }));
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  const { add, transport, source, publish, offer, answer } = sharedScreen([vp8, h264, h265, av1]);
  source.getVideoTracks()[0].getSettings = () => ({ width: 1280, height: 720 });
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    expect(encodingInfo).not.toHaveBeenCalled();
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265 })]);
  } finally { transport.close(); }
});

test("picture nomination rechecks the current codec mode after an Auto capability probe", async () => {
  let resolveVerdict!: (info: MediaCapabilitiesInfo) => void;
  const verdict = new Promise<MediaCapabilitiesInfo>(resolve => { resolveVerdict = resolve; });
  const encodingInfo = vi.fn(() => verdict);
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  const { add, transport, publish, offer, answer } = sharedScreen([vp8, h264, h265, av1]);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(encodingInfo).toHaveBeenCalledOnce());
    publish("offer", automaticVideoCodecPreference("h264", "h265"));
    resolveVerdict({ supported: true, smooth: false, powerEfficient: true });
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265 })]);
  } finally { transport.close(); }
});

test("picture nomination rechecks the requested profile after an Auto capability probe", async () => {
  let resolveVerdict!: (info: MediaCapabilitiesInfo) => void;
  const verdict = new Promise<MediaCapabilitiesInfo>(resolve => { resolveVerdict = resolve; });
  const encodingInfo = vi.fn(({ video }: MediaEncodingConfiguration) => video?.framerate === 30
    ? verdict : Promise.resolve({ supported: true, smooth: true, powerEfficient: false }));
  vi.stubGlobal("navigator", { mediaCapabilities: { encodingInfo } });
  const { add, transport, publish, offer, answer } = sharedScreen([vp8, h264, h265, av1]);
  try {
    publish();
    answer(await offer());
    await vi.waitFor(() => expect(encodingInfo).toHaveBeenCalledOnce());
    publish("offer", automaticVideoCodecPreference("h264"), 60);
    resolveVerdict({ supported: true, smooth: false, powerEfficient: true });
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(3));
    expect(add.mock.calls[2][1].sendEncodings).toEqual([expect.objectContaining({ codec: h265, maxFramerate: 60 })]);
    expect(encodingInfo).toHaveBeenLastCalledWith({ type: "webrtc", video: {
      contentType: `${h265.mimeType}; ${h265.sdpFmtpLine}`, width: 1280, height: 720, framerate: 48, bitrate: 1_000_000,
    } });
  } finally { transport.close(); }
});
