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
    receiver: { track: { kind: track.kind } }, currentDirection: "sendrecv", setCodecPreferences: vi.fn(),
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
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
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
      kind: "screen", stream: new MediaStream([track("video")]), codec: { primary: "h264", vp8Fallback: false },
    }]]));
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.results[0].value.setCodecPreferences).toHaveBeenCalledWith([h264]);
    expect(outgoingFailed).not.toHaveBeenCalled();
    expect(await transport.configureVideoCodec("screen", "vp8")).toEqual(["refused"]);
  } finally { transport.close(); }
});
