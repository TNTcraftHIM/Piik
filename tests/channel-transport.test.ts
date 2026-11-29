import { afterEach, expect, test, vi } from "vitest";
import { ChannelTransport } from "../src/client/channel/transport";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function track(kind: "audio" | "video"): MediaStreamTrack {
  return { kind, readyState: "live", clone: () => track(kind), stop: vi.fn() } as unknown as MediaStreamTrack;
}

// A refused offer names the senders it carried and no others. The screen goes on with what it had while its
// picture is live, and fails as a whole, releasing every sender once, when no picture is left.
test.each([["no picture", false], ["a live picture and its sound", true]] as const)("a refused offer leaves a screen that had %s", async (_, establishedPicture) => {
  vi.stubGlobal("MediaStream", class {
    readonly id = crypto.randomUUID();
    constructor(private tracks: MediaStreamTrack[] = []) {}
    getTracks() { return [...this.tracks]; }
    addTrack(track: MediaStreamTrack) { this.tracks.push(track); }
    removeTrack(track: MediaStreamTrack) { this.tracks = this.tracks.filter(current => current !== track); }
  });
  const add = vi.fn((track: MediaStreamTrack, init: RTCRtpTransceiverInit) => ({
    sender: { track, stream: init.streams![0], getParameters: () => ({ encodings: [] }) },
    receiver: { track: { kind: track.kind } }, currentDirection: "sendrecv",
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
