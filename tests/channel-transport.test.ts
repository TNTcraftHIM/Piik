import { afterEach, expect, test, vi } from "vitest";
import type { Av1PictureSignal, ChannelSignal } from "../src/client/channel/protocol";
import { ChannelTransport } from "../src/client/channel/transport";
import { automaticVideoCodecPreference } from "../src/client/webrtc/video-codec";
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
    let encodings = init.sendEncodings ?? [];
    const stop = vi.fn();
    return {
      sender: { track: typeof media === "string" ? null : media, setStreams() {}, async replaceTrack(next: MediaStreamTrack) { this.track = next; }, stream: init.streams![0],
        getParameters: () => ({ encodings: encodings.map(encoding => ({ ...encoding })), codecs: globalThis.RTCRtpSender?.getCapabilities("video")?.codecs ?? [] }),
        async setParameters(next: RTCRtpSendParameters) { encodings = next.encodings; } },
      receiver: { track: { kind: typeof media === "string" ? media : media.kind } }, mid: null as string | null, setCodecPreferences: vi.fn(), stop,
      get currentDirection() { return stop.mock.calls.length ? "stopped" : init.direction; },
    };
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
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const transport = new ChannelTransport({ polite: true, iceServers: [], send, receive() {}, connected() {}, roomData() {}, failed, outgoingFailed, ...viewer });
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
    const wrapper = add.mock.calls[0][1].streams![0];
    const established = transport.pc.getSenders().filter(sender => sender.track);

    const addition = establishedPicture ? track("audio") : picture;
    source.addTrack(addition);
    transport.setOutgoing(outputs);
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("Channel local offer failed", { flows: ["screen"] }, expect.any(DOMException)));

    expect(transport.pc.getSenders().filter(sender => sender.track)).toEqual(establishedPicture ? established : []);
    expect(wrapper.getTracks()).toEqual(establishedPicture ? [picture, audio] : []);
    expect(outgoingFailed.mock.calls).toEqual(establishedPicture ? [] : [["screen"]]);
    expect(failed).not.toHaveBeenCalled();
    for (const sourceTrack of source.getTracks()) expect(sourceTrack.stop).not.toHaveBeenCalled();
    expect(transport.setOutgoing(new Map())).toBe(establishedPicture);
  } finally { transport.close(); }
});

test.each(["attach", "rebind"] as const)("a refused companion %s preserves the picture and other sound", async failure => {
  const { add, transport, outgoingFailed } = setup();
  const picture = track("video"), rejected = track("audio"), sibling = track("audio");
  const source = new MediaStream([picture]);
  const publish = (id: string) => transport.setOutgoing(new Map([[id, { kind: "screen", stream: source }]]));
  try {
    if (failure === "rebind") {
      source.removeTrack(picture);
      source.addTrack(rejected);
      source.addTrack(sibling);
      publish("old");
      transport.setOutgoing(new Map());
      vi.spyOn(add.mock.results[0].value.sender, "replaceTrack").mockRejectedValueOnce(new Error("slot refused"));
      source.addTrack(picture);
      publish("screen");
    } else {
      publish("screen");
      source.addTrack(rejected);
      add.mockImplementationOnce(() => { throw new Error("attach refused"); });
      publish("screen");
    }
    const wrapper = add.mock.calls[0][1].streams![0];
    await vi.waitFor(() => expect(wrapper.getTracks()).toEqual(failure === "rebind" ? [sibling, picture] : [picture]));
    if (failure === "rebind") expect(add.mock.results[1].value.sender.track).toBe(sibling);
    expect(outgoingFailed).not.toHaveBeenCalled();
  } finally { transport.close(); }
});

test("manual H264 with no local FMTP uses the existing single-family offer", async () => {
  const { add, outgoingFailed, transport } = setup();
  const h264 = { mimeType: "video/H264", clockRate: 90000 };
  const vp8 = { mimeType: "video/VP8", clockRate: 90000 };
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [vp8, h264] }) });
  try {
    transport.setOutgoing(new Map([["screen", {
      kind: "screen", stream: new MediaStream([track("video")]), codec: { primary: "h264", vp8Fallback: false, automatic: false },
    }]]));
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.results[0].value.setCodecPreferences).toHaveBeenCalledWith([h264]);
    expect(outgoingFailed).not.toHaveBeenCalled();
    expect(await transport.configureVideoCodec("screen", "vp8")).toEqual(["refused"]);
  } finally { transport.close(); }
});

const av1 = { mimeType: "video/AV1", clockRate: 90000 }, vp8 = { mimeType: "video/VP8", clockRate: 90000 };
const h264 = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "packetization-mode=1" };

/** A screen with its sound, shared under the automatic choice, and what drives its pair. */
function sharedScreen() {
  const context = setup(true), { send, transport } = context;
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [vp8, h264, av1] }) });
  const source = new MediaStream([track("video"), track("audio")]);
  /** null: the viewer is not on the flow, or its sharer fixed the format. */
  const publish = (av1: "offer" | "hold" | null = "offer", codec = automaticVideoCodecPreference("h264"), maxFramerate = 30) => transport.setOutgoing(new Map([["screen", {
    kind: "screen" as const, stream: source, codec, av1: av1 ?? undefined,
    profile: { resolution: { width: 1920, height: 1080 }, maxFramerate, maxBitrate: 4_000_000, degradationPreference: "maintain-resolution" as const },
  }]]));
  /** The offer a Browser asks for once a sender is added or stopped. */
  const offer = async (): Promise<ChannelSignal> => {
    const sent = send.mock.calls.length;
    transport.pc.onnegotiationneeded?.(new Event("negotiationneeded"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));
    return send.mock.lastCall![0];
  };
  const answer = (to: ChannelSignal, picture?: Av1PictureSignal) =>
    transport.signal({ exchangeId: to.exchangeId, description: { type: "answer", sdp: "answer" }, ...(picture && { picture }) });
  return { ...context, source, publish, offer, answer };
}

/** A screen its viewer has proved, up to the offer that carries a better picture beside it. */
async function offeredPicture() {
  const context = sharedScreen(), { add, publish, offer, answer } = context;
  publish();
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
  const { add, send, transport, answer, offered, picture, candidate, flow, better } = await offeredPicture();
  try {
    expect(add.mock.calls[2]).toEqual(["video", expect.objectContaining({ direction: "sendonly", sendEncodings: [expect.objectContaining({ codec: av1 })] })]);
    expect(candidate.setCodecPreferences).toHaveBeenCalledWith([av1, h264, vp8]);
    expect(offered).toMatchObject({ picture: { ...better, exchangeId: offered.exchangeId, state: "offered" }, tracks: [flow] });
    expect(candidate.sender.track).toBeNull();

    answer(offered, { ...picture, state: "accepted" });
    await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
    const sent = send.mock.calls.length;
    transport.signal({ picture: { ...picture, state: "presented" } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(sent + 1));

    // Sound stays where it was, so the screen now names both streams, and the first picture's sender is released.
    const moved: ChannelSignal = send.mock.lastCall![0];
    expect(moved.picture).toBeUndefined();
    expect(moved.tracks).toHaveLength(2);
    expect(moved.tracks).toEqual(expect.arrayContaining([flow, better]));
    expect(add.mock.results[0].value.sender.track).toBeNull();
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

    publish(null, { primary: "h264", vp8Fallback: false, automatic: false });
    expect(await transport.configureVideoCodec("screen", "h264")).toEqual(["applied"]);
    expect(chosen()).toEqual(h264);

    // The automatic choice does not change this sender back in place: the viewer proves the better picture again.
    publish();
    expect(await transport.configureVideoCodec("screen", "h264", true)).toEqual(["applied"]);
    expect(chosen()).toEqual(h264);
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(4));
    const again = await offer();
    expect(again.picture).toMatchObject({ streamId: add.mock.calls[3][1].streams![0].id, state: "offered" });

    // A choice made during that trial reaches the flow's sender and leaves the candidate alone.
    expect(await transport.configureVideoCodec("screen", "h264", true)).toEqual(["applied"]);
  } finally { transport.close(); }
});

// The candidate is withdrawn and the screen stays as it was. A source the viewer judged, or that ran out its wait,
// is not offered again while the viewer goes on with the flow at the same settings; one the sharer's side withdrew is.
test.each([
  ["an answer that does not accept it", "hold", false],
  ["the viewer's failure", "hold", false],
  ["the viewer's failure, after which the viewer leaves the flow and takes it up again", null, true],
  ["the viewer's failure, after which its sharer changes the picture's settings", "settings", true],
  ["the end of its wait", "hold", false],
  ["another route the pair compares", "hold", true],
] as const)("a better picture ends with %s", async (ending, meanwhile, again) => {
  vi.useFakeTimers();
  const { add, transport, publish, offer, answer, offered, picture, candidate, flow } = await offeredPicture();
  try {
    if (ending === "an answer that does not accept it") answer(offered);
    else {
      answer(offered, { ...picture, state: "accepted" });
      await vi.waitFor(() => expect(candidate.sender.track).not.toBeNull());
      if (ending.startsWith("the viewer's failure")) transport.signal({ picture: { ...picture, state: "failed" } });
      else if (ending === "the end of its wait") vi.advanceTimersByTime(SCREEN_PREPARE_MS);
      else publish(meanwhile as "hold");
    }
    await vi.waitFor(() => expect(candidate.stop).toHaveBeenCalledOnce());
    const withdrawn = await offer();
    expect(withdrawn).toMatchObject({ tracks: [flow] });
    expect(withdrawn.picture).toBeUndefined();

    answer(withdrawn);
    // What happens to the flow before the viewer has proved it again.
    if (meanwhile === "settings") publish("hold", undefined, 15);
    else publish(meanwhile);
    publish();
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
  const offered: Av1PictureSignal = { flowId: "screen", streamId: stream.id, exchangeId: "offered", state: "offered" };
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
