import * as debug from "../src/client/lib/debug";
import { afterEach, expect, it, vi } from "vitest";
import {
  applyVideoCodecPreference,
  automaticVideoCodecPreference,
  canRequestBrowserCodec,
  lockedCodecPreferences,
  switchableCodecPreferences,
  supportsH264Receive,
  manualVideoCodecPreference,
  normalizeVideoOfferSdp,
  withoutVideoOrientation,
} from "../src/client/webrtc/video-codec";
import { negotiatedCodec, supportsPoolCodec } from "../src/client/media/browser-encoding-stats";
import { changeSenderCodec } from "../src/client/webrtc/sender-codec";
import { preferredVideoCodecForTrack, verifyManualVideoCodec } from "../src/client/webrtc/video-codec-preflight";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("only offers supported manual formats for browser capture", () => {
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [{ mimeType: "video/AV1" }] }) });
  expect(canRequestBrowserCodec("auto")).toBe(true);
  expect(canRequestBrowserCodec("vp8")).toBe(true);
  expect(canRequestBrowserCodec("av1")).toBe(true);
  expect(canRequestBrowserCodec("h265")).toBe(false);
});

it.each(["deadline", "cancel"] as const)("releases the probe clone and both PCs when setup never completes (%s)", async reason => {
  vi.useFakeTimers();
  const connections: { close: ReturnType<typeof vi.fn> }[] = [];
  const stop = vi.fn();
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264", sdpFmtpLine: "packetization-mode=1" }] }) });
  vi.stubGlobal("RTCPeerConnection", class {
    close = vi.fn();
    constructor() { connections.push(this); }
    addTransceiver() { return { setCodecPreferences() {}, sender: {} }; }
    createOffer() { return new Promise<RTCSessionDescriptionInit>(() => {}); }
  });
  const track = { kind: "video", readyState: "live", clone: () => ({ stop }) } as unknown as MediaStreamTrack;
  const abort = new AbortController();
  const selecting = preferredVideoCodecForTrack(track, abort.signal);
  const outcome = reason === "cancel" ? expect(selecting).rejects.toMatchObject({ name: "AbortError" }) : expect(selecting).resolves.toBe("vp8");
  if (reason === "cancel") abort.abort();
  else await vi.advanceTimersByTimeAsync(4000);
  await outcome;
  expect(connections).toHaveLength(2);
  for (const pc of connections) expect(pc.close).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(track.readyState).toBe("live");
  expect(vi.getTimerCount()).toBe(0);
});

it("encodes the probe clone with the share's hint and leaves the source's alone", async () => {
  const clone = { contentHint: "", stop: vi.fn() };
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [] }) });
  vi.stubGlobal("RTCPeerConnection", class {
    close() {}
    addTransceiver() { return { setCodecPreferences() {}, sender: {} }; }
  });
  const track = { kind: "video", readyState: "live", contentHint: "", clone: () => clone } as unknown as MediaStreamTrack;
  await expect(preferredVideoCodecForTrack(track, new AbortController().signal, "detail")).resolves.toBe("vp8");
  expect(clone.contentHint).toBe("detail");
  expect(track.contentHint).toBe("");
});

it.each(["\r\n", "\n"])("removes orphan codec attributes within each offered video section (%j)", newline => {
  const lines = [
    "v=0", "a=x-session:keep",
    "m=video 9 UDP/TLS/RTP/SAVPF 120 124", "a=mid:0", "a=ice-ufrag:unchanged",
    "a=rtpmap:120 VP8/90000", "a=rtpmap:124 rtx/90000", "a=fmtp:124 apt=120",
    "a=rtcp-fb:120 nack", "a=rtcp-fb:* transport-cc", "a=x-video:keep",
    "a=fmtp:126 profile-level-id=42e01f", "a=rtcp-fb:126 nack pli",
    "m=video 9 UDP/TLS/RTP/SAVPF 126", "a=mid:1", "a=rtpmap:126 H264/90000",
    "a=fmtp:126 profile-level-id=42e01f;packetization-mode=1", "a=rtcp-fb:126 nack",
    "a=rtcp-fb:120 nack pli",
    "m=audio 9 UDP/TLS/RTP/SAVPF 0", "a=fmtp:0 keep-audio",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "a=sctp-port:5000", "",
  ];
  const omitted = new Set([11, 12, 18]);
  const expected = lines.filter((_line, index) => !omitted.has(index)).join(newline);
  expect(normalizeVideoOfferSdp(lines.join(newline))).toBe(expected);
  expect(normalizeVideoOfferSdp(expected)).toBe(expected);
});

it("preserves valid codec parameters, feedback and opaque data without reserializing SDP", () => {
  const sdp = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96 97\r\n" +
    "a=rtpmap:96 H264/90000\r\na=fmtp:96 profile-level-id=42e034;packetization-mode=1\r\n" +
    "a=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\na=rtcp-fb:96 nack\r\n" +
    "a=rtcp-fb:* transport-cc\r\na=unknown:exact spacing  and values\r\n";
  expect(normalizeVideoOfferSdp(sdp)).toBe(sdp);
});

it("declines CVO while retaining the other negotiated header extensions", () => {
  const section = "m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n";
  const cvo = "a=extmap:13/sendrecv urn:3gpp:video-orientation\r\n";
  expect(normalizeVideoOfferSdp(section + cvo)).toBe(section + cvo);
  expect(withoutVideoOrientation(section + cvo)).toBe(section);
});

it("lets only automatic H.264 fall back to VP8", () => {
  expect(automaticVideoCodecPreference("h264")).toEqual({ primary: "h264", vp8Fallback: true });
  expect(automaticVideoCodecPreference("vp8")).toEqual({ primary: "vp8", vp8Fallback: false });
});

const h264 = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "packetization-mode=1" };
const vp8 = { mimeType: "video/VP8", clockRate: 90000 };
const av1 = { mimeType: "video/AV1", clockRate: 90000 };
const h265 = { mimeType: "video/H265", clockRate: 90000 };
const rtx = { mimeType: "video/rtx", clockRate: 90000 };
const families = { h264, vp8, av1, h265 };
function capabilities(...codecs: RTCRtpCodec[]) {
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs }) });
}

it("Auto offers only compatible formats and their repair, whatever else the Browser sends", () => {
  capabilities(av1, vp8, rtx, h264, h265);
  const auto = automaticVideoCodecPreference("h264");
  const setCodecPreferences = vi.fn();
  expect(applyVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, auto)).toEqual([h264, vp8, rtx]);
  expect(setCodecPreferences).toHaveBeenCalledExactlyOnceWith([h264, vp8, rtx]);
  capabilities(av1, vp8);
  expect(lockedCodecPreferences("h265")).toBeUndefined();
  expect(switchableCodecPreferences("h265")).toBeUndefined();
});

it("keeps legacy H264 without FMTP in fixed offers and excludes packetization mode zero", () => {
  const legacy = { mimeType: "video/H264", clockRate: 90000 };
  capabilities(legacy, { ...h264, sdpFmtpLine: "packetization-mode=0" }, vp8, rtx);
  expect(lockedCodecPreferences("h264")).toEqual([legacy, rtx]);
  expect(switchableCodecPreferences("h264")).toBeUndefined();
});

it.each(["  PACKETIZATION-MODE=1  ; profile-level-id=42E01F", "profile-level-id=42e01f; packetization-mode=1\t "])(
  "matches the same H264 configuration across offer, pool and sender readback (%j)", async sdpFmtpLine => {
    const offered = { ...h264, mimeType: "Video/h264", sdpFmtpLine };
    const selected = { ...h264, sdpFmtpLine: "profile-level-id=42e01f;packetization-mode=1" };
    capabilities(offered);
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [offered] }) });
    const sender = { getParameters: () => ({ codecs: [offered], encodings: [{ codec: selected }] }), setParameters: vi.fn() };
    expect(supportsPoolCodec(offered)).toBe(true);
    expect(negotiatedCodec(encoded(selected) as unknown as RTCStatsReport)).toBe(offered);
    expect(await changeSenderCodec(sender as unknown as RTCRtpSender, "h264", new AbortController().signal)).toBe("applied");
    expect(sender.setParameters).not.toHaveBeenCalled();
    expect(switchableCodecPreferences("h264")).toEqual([offered]);
    expect(lockedCodecPreferences("h264")).toEqual([offered]);
    expect(supportsH264Receive()).toBe(true);
  },
);

it.each([undefined, "", "packetization-mode=0 ", "packetization-mode=10", "x-packetization-mode=1"])(
  "requires explicit H264 mode one outside the legacy fixed offer (%j)", sdpFmtpLine => {
    const codec = { ...h264, sdpFmtpLine };
    capabilities(codec);
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [codec] }) });
    expect(lockedCodecPreferences("h264")).toEqual(sdpFmtpLine ? undefined : [codec]);
    expect(supportsH264Receive()).toBe(!sdpFmtpLine);
    expect(switchableCodecPreferences("h264")).toBeUndefined();
    expect(supportsPoolCodec(codec)).toBe(false);
  },
);

it("keeps VP8 and AV1 poolable and HEVC available only outside the pool", () => {
  for (const family of ["vp8", "av1", "h265"] as const) {
    const codec = families[family];
    capabilities(codec);
    expect(switchableCodecPreferences(family)).toEqual([codec]);
    expect(supportsPoolCodec(codec)).toBe(family !== "h265");
  }
});

function probe(getStats: () => Promise<unknown>, connect?: (pc: RTCPeerConnection) => void) {
  const setCodecPreferences = vi.fn(), close = vi.fn();
  const parameters = { encodings: [{ active: true }], transactionId: "probe" };
  const getParameters = vi.fn(() => ({ ...parameters }));
  const setParameters = vi.fn(async (_settings: RTCRtpSendParameters) => {});
  const clone = { stop: vi.fn(), contentHint: "" };
  const track = { kind: "video", readyState: "live", clone: () => clone } as unknown as MediaStreamTrack;
  vi.stubGlobal("RTCPeerConnection", class {
    close = close;
    iceGatheringState = connect ? "gathering" : "complete";
    constructor(config: RTCConfiguration) { expect(config.iceServers).toEqual([]); connect?.(this as unknown as RTCPeerConnection); }
    localDescription = { sdp: "v=0" };
    addTransceiver() { return { setCodecPreferences, sender: { getStats, getParameters, setParameters } }; }
    async createOffer() { return this.localDescription; }
    async createAnswer() { return this.localDescription; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
  });
  return { setCodecPreferences, close, clone, track, abort: new AbortController(), parameters, getParameters, setParameters };
}

function encoded(...formats: (RTCRtpCodec | undefined)[]) {
  const stats = new Map<string, unknown>();
  formats.forEach((codec, i) => {
    if (codec) stats.set("codec" + i, codec);
    stats.set("out" + i, { type: "outbound-rtp", kind: "video", codecId: "codec" + i, framesEncoded: 1 });
  });
  return stats;
}

it.each(["remote offer", "queued ICE", "sender stats"])("a cancelled probe does not start %s after SDP settles", async step => {
  capabilities(h264);
  const peers: RTCPeerConnection[] = [];
  const next = vi.fn(() => new Promise<never>(() => {}));
  const p = probe(next, pc => peers.push(pc));
  const run = verifyManualVideoCodec(p.track, "h264", p.abort.signal);
  const [sender, receiver] = peers;
  let finish!: () => void;
  const hold = () => new Promise<void>(resolve => { finish = resolve; });
  if (step === "remote offer") {
    sender.setLocalDescription = hold;
    receiver.setRemoteDescription = next;
  } else if (step === "queued ICE") {
    sender.setLocalDescription = async () => {
      sender.onicecandidate?.({ candidate: { candidate: "early" } } as RTCPeerConnectionIceEvent);
    };
    receiver.setRemoteDescription = hold;
    receiver.addIceCandidate = next;
  } else sender.setRemoteDescription = hold;
  const outcome = expect(run).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(finish).toBeDefined());
  // The SDP promise wins the race, then cancellation arrives before its continuation runs.
  finish();
  p.abort.abort();
  await outcome;
  expect(p.close).toHaveBeenCalledTimes(2);
  expect(p.clone.stop).toHaveBeenCalledOnce();
  expect(next).not.toHaveBeenCalled();
});


it.each(["encode", "stale", "failed", "deadline", "cancel", "cancel before SDP", "late failure"] as const)(
  "the local codec probe trickles only to its other peer without waiting for gathering (%s)", async mode => {
    vi.useFakeTimers();
    capabilities(h264);
    const peers: RTCPeerConnection[] = [], delivered: string[] = [];
    let saved!: (candidate: string | null) => void;
    const p = probe(async () => mode === "late failure" ? new Map() : encoded(h264), pc => {
      const side = peers.length;
      peers.push(pc);
      pc.setLocalDescription = async () => {
        const listener = pc.onicecandidate;
        const emit = (candidate: string | null) => listener?.call(pc, {
          candidate: candidate === null ? null : { candidate },
        } as RTCPeerConnectionIceEvent);
        if (!side) saved = emit;
        emit("early-" + side);
        emit(null);
      };
      pc.setRemoteDescription = async description => {
        if (mode === "cancel before SDP") return new Promise<void>(() => {});
        await Promise.resolve();
        Object.assign(pc, { remoteDescription: description });
      };
      pc.addIceCandidate = async candidate => {
        if (!pc.remoteDescription) throw new Error("candidate before SDP");
        const value = candidate!.candidate!;
        delivered.push(side + ":" + value);
        if (value === "early-0") {
          if (mode === "stale") throw new DOMException("stale", "OperationError");
          if (mode === "failed") throw new Error("candidate failed");
          if (mode === "cancel" || mode === "deadline") return new Promise<void>(() => {});
        }
        if (value === "late" && mode === "late failure") throw new Error("late failure");
      };
    });
    const run = verifyManualVideoCodec(p.track, "h264", p.abort.signal);
    const outcome = run.then(() => "encoded", error => error.name === "AbortError" ? error.name : error.message);
    await vi.advanceTimersByTimeAsync(0);
    if (mode.startsWith("cancel")) p.abort.abort();
    if (mode === "late failure") saved("late");
    await vi.advanceTimersByTimeAsync(0);
    if (mode !== "deadline") expect(p.close).toHaveBeenCalledTimes(2);
    else {
      expect(p.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4000);
    }
    expect(await outcome).toBe(mode.startsWith("cancel") ? "AbortError"
      : mode === "encode" || mode === "stale" ? "encoded" : "capture_unavailable");
    expect(delivered).toEqual(mode === "cancel before SDP" ? [] : ["1:early-0", ...(["failed", "deadline", "cancel"].includes(mode) ? [] : ["0:early-1"]),
      ...(mode === "late failure" ? ["1:late"] : [])]);
    const before = delivered.length;
    saved("retired");
    expect(delivered).toHaveLength(before);
    expect(peers.every(pc => pc.onicecandidate === null)).toBe(true);
    expect(p.close).toHaveBeenCalledTimes(2);
    expect(p.clone.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["during SDP", "during flush"])("delivers early ICE and the end marker in order (%s)", async phase => {
  vi.useFakeTimers();
  capabilities(h264);
  const peers: RTCPeerConnection[] = [], delivered: string[] = [];
  let emit!: (candidate: string | null) => void, release!: () => void;
  const p = probe(async () => encoded(h264), pc => {
    const receiver = peers.length > 0;
    peers.push(pc);
    pc.setLocalDescription = async () => {
      if (receiver) return;
      emit = value => pc.onicecandidate?.call(pc, {
        candidate: value === null ? null : { candidate: value, sdpMid: "0" },
      } as RTCPeerConnectionIceEvent);
      emit("first");
      emit("second");
      if (phase === "during SDP") emit("");
    };
    pc.setRemoteDescription = async description => {
      Object.assign(pc, { remoteDescription: description });
      if (receiver && phase === "during SDP") emit(null);
    };
    pc.addIceCandidate = async candidate => {
      delivered.push(candidate!.candidate!);
      if (candidate!.candidate === "first") await new Promise<void>(resolve => { release = resolve; });
    };
  });
  const run = verifyManualVideoCodec(p.track, "h264", p.abort.signal);
  await vi.advanceTimersByTimeAsync(0);
  if (phase === "during flush") { emit("third"); emit(""); emit(null); }
  release();
  await run;
  expect(delivered).toEqual(["first", "second", ...(phase === "during flush" ? ["third"] : []), ""]);
  expect(p.clone.stop).toHaveBeenCalledOnce();
  expect(p.close).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["h264", "vp8", "av1", "h265"] as const)("locks and verifies only manual %s before sharing", async mode => {
  capabilities(h264, vp8, av1, h265, rtx);
  const pref = manualVideoCodecPreference(mode);
  expect(pref).toEqual({ primary: mode, strict: true, vp8Fallback: false });
  const expected = [families[mode], rtx];
  const setCodecPreferences = vi.fn();
  expect(applyVideoCodecPreference({ setCodecPreferences } as unknown as RTCRtpTransceiver, { ...pref, vp8Fallback: true })).toEqual(expected);
  expect(setCodecPreferences).toHaveBeenCalledExactlyOnceWith(expected);
  const switchable = switchableCodecPreferences(mode)!;
  expect(switchable[0]).toBe(families[mode]);
  expect(new Set(switchable)).toEqual(new Set([h264, vp8, av1, h265, rtx]));
  const p = probe(async () => encoded(families[mode]));
  await verifyManualVideoCodec(p.track, mode, p.abort.signal, "motion");
  expect(p.setCodecPreferences).toHaveBeenCalledExactlyOnceWith(expected);
  expect(p.setParameters).toHaveBeenCalledExactlyOnceWith({ ...p.parameters, degradationPreference: "maintain-resolution" });
  expect(p.clone.contentHint).toBe("motion");
  expect(p.clone.stop).toHaveBeenCalledOnce();
  expect(p.close).toHaveBeenCalledTimes(2);
});

it.each(["missing", "mismatch", "mixed", "unknown", "deadline", "cancel"] as const)(
  "manual AV1 rejects an unproved or cancelled encode (%s)", async reason => {
    vi.useFakeTimers();
    capabilities(...(reason === "missing" ? [vp8] : [av1, vp8]));
    const p = probe(async () => {
      if (reason === "mismatch") return encoded(vp8);
      if (reason === "mixed") return encoded(av1, vp8);
      if (reason === "unknown") return encoded(av1, undefined);
      return new Promise<never>(() => {});
    });
    const result = verifyManualVideoCodec(p.track, "av1", p.abort.signal);
    const outcome = reason === "cancel" ? expect(result).rejects.toMatchObject({ name: "AbortError" })
      : expect(result).rejects.toThrow(reason === "missing" ? "video_codec_unsupported"
        : reason === "mismatch" || reason === "mixed" ? "capture_codec_not_negotiated" : "capture_unavailable");
    if (reason === "cancel") { await vi.advanceTimersByTimeAsync(1); p.abort.abort(); }
    else if (reason === "deadline" || reason === "unknown") await vi.advanceTimersByTimeAsync(4000);
    await outcome;
    expect(p.close).toHaveBeenCalledTimes(2);
    expect(p.clone.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["read", "write"] as const)("accepts a real encode when a probe preference %s fails", async stage => {
  capabilities(h264);
  const p = probe(async () => encoded(h264));
  if (stage === "read") p.getParameters.mockImplementationOnce(() => { throw new Error("unavailable"); });
  else p.setParameters.mockRejectedValueOnce(new DOMException("unsupported", "NotSupportedError"));
  await expect(preferredVideoCodecForTrack(p.track, p.abort.signal)).resolves.toBe("h264");
  expect(p.getParameters).toHaveBeenCalledOnce();
  expect(p.setParameters).toHaveBeenCalledTimes(stage === "write" ? 1 : 0);
  expect(p.close).toHaveBeenCalledTimes(2);
});

it.each(["deadline", "cancel"] as const)("stops a stalled probe preference write before negotiation (%s)", async reason => {
  vi.useFakeTimers();
  capabilities(h264);
  const offer = vi.fn();
  const p = probe(async () => encoded(h264), pc => { pc.createOffer = offer; });
  p.setParameters.mockImplementationOnce(() => new Promise<void>(() => {}));
  const result = verifyManualVideoCodec(p.track, "h264", p.abort.signal);
  const outcome = reason === "cancel" ? expect(result).rejects.toMatchObject({ name: "AbortError" })
    : expect(result).rejects.toThrow("capture_unavailable");
  if (reason === "cancel") p.abort.abort();
  else await vi.advanceTimersByTimeAsync(4000);
  await outcome;
  expect(p.setParameters).toHaveBeenCalledOnce();
  expect(offer).not.toHaveBeenCalled();
  expect(p.close).toHaveBeenCalledTimes(2);
  expect(p.clone.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps missing Browser evidence distinct from unsupported formats and never falls back in manual mode", async () => {
  vi.stubGlobal("RTCRtpSender", {});
  const p = probe(async () => encoded(vp8));
  await expect(verifyManualVideoCodec(p.track, "h264", p.abort.signal)).rejects.toThrow("capture_unavailable");
  expect(p.setCodecPreferences).not.toHaveBeenCalled();
  capabilities(vp8, h264);
  await expect(verifyManualVideoCodec(p.track, "h264", p.abort.signal)).rejects.toThrow("capture_codec_not_negotiated");
  const logged = vi.spyOn(debug, "debugEvent");
  try {
    await expect(preferredVideoCodecForTrack(p.track, p.abort.signal)).resolves.toBe("vp8");
    p.abort.abort();
    await expect(preferredVideoCodecForTrack(p.track, p.abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(logged.mock.calls.filter(([, name]) => name === "auto-encode-probe-fallback"))
      .toEqual([["webrtc", "auto-encode-probe-fallback", { attempted: "h264", selected: "vp8" }]]);
  } finally { logged.mockRestore(); }
});

it("rejects a cancelled choice before cloning or opening the local pair", async () => {
  const p = probe(async () => encoded(h265));
  p.abort.abort();
  await expect(verifyManualVideoCodec(p.track, "h265", p.abort.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(p.close).not.toHaveBeenCalled();
  expect(p.clone.stop).not.toHaveBeenCalled();
});

it.each(["cancel", "deadline", "live"] as const)("reports a rejected probe preference only while live (%s)", async reason => {
  vi.useFakeTimers();
  capabilities(h264);
  const p = probe(async () => encoded(h264));
  const logged = vi.spyOn(debug, "debugEvent");
  try {
    let reject!: (error: Error) => void;
    p.setParameters.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
    const result = preferredVideoCodecForTrack(p.track, p.abort.signal);
    if (reason === "cancel") {
      p.abort.abort();
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
    } else if (reason === "deadline") {
      await vi.advanceTimersByTimeAsync(4000);
      await expect(result).resolves.toBe("vp8");
    }
    reject(new Error("unavailable"));
    if (reason === "live") await expect(result).resolves.toBe("h264");
    await vi.advanceTimersByTimeAsync(0);
    expect(logged.mock.calls.filter(([, name]) => name === "codec-probe-preference-unavailable"))
      .toHaveLength(reason === "live" ? 1 : 0);
  } finally { logged.mockRestore(); }
});

it("does not offer when cancellation follows the preference resolution in the same turn", async () => {
  capabilities(h264);
  const offer = vi.fn();
  const p = probe(async () => encoded(h264), pc => { pc.createOffer = offer; });
  const written = Promise.resolve();
  p.setParameters.mockReturnValueOnce(written);
  const result = verifyManualVideoCodec(p.track, "h264", p.abort.signal);
  await written;
  p.abort.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(offer).not.toHaveBeenCalled();
});
