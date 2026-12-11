import { afterEach, describe, expect, test, vi } from "vitest";
import { ChannelTransport } from "../src/client/channel/transport";
import { observeDebugConnection, remoteCandidateTraversalPath } from "../src/client/lib/debug-webrtc";
import {
  SymmetricSrflxPredictor,
  isValidPublicIpv4,
  predictSymmetricPorts,
} from "../src/client/webrtc/symmetric-srflx-predictor";

const sdp = (ufrag = "gen1") =>
  `v=0\r\na=group:BUNDLE data video\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:data\r\na=ice-ufrag:${ufrag}\r\nm=video 0 UDP/TLS/RTP/SAVPF 96\r\na=mid:video\r\n`;

function srflx(
  port: number,
  options: {
    ip?: string;
    ufrag?: string | null;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
    extra?: string;
    proto?: string;
    component?: number;
    type?: string;
    origin?: "linear";
  } = {},
) {
  const {
    ip = "203.0.113.7",
    ufrag = "gen1",
    sdpMid = "data",
    sdpMLineIndex = 0,
    extra = "raddr 192.168.1.9 rport 51234 generation 0",
    proto = "udp",
    component = 1,
    type = "srflx",
    origin,
  } = options;
  const line = `candidate:842163049 ${component} ${proto} 1677729535 ${ip} ${port} typ ${type}${extra ? ` ${extra}` : ""}`;
  return {
    candidate: line,
    ...(sdpMid !== undefined ? { sdpMid } : {}),
    ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
    ...(ufrag !== undefined ? { usernameFragment: ufrag } : {}),
    ...(origin ? { origin } : {}),
  };
}

function candidatePorts(candidates: readonly RTCIceCandidateInit[]): number[] {
  return candidates.map(item => Number(item.candidate!.trim().split(/\s+/)[5]));
}

class MockPeer extends EventTarget {
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "checking";
  signalingState: RTCSignalingState = "stable";
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  addIceCandidate = vi.fn(async (_candidate: RTCIceCandidateInit | null) => {});
  setRemoteDescription = vi.fn(async (value: RTCSessionDescriptionInit) => { this.remoteDescription = value; });
  setLocalDescription = vi.fn(async (value: RTCSessionDescriptionInit) => { this.localDescription = value; });
  createAnswer = vi.fn(async () => ({ type: "answer" as const, sdp: sdp() }));
  getStats = vi.fn(async () => new Map());
  getSenders = () => [];
  getReceivers = () => [];
  getTransceivers = () => [];
  close = vi.fn();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("isValidPublicIpv4", () => {
  test("rejects private, CGNAT, loopback, link-local, unspecified, multicast, broadcast, and malformed addresses", () => {
    for (const invalid of [
      "0.0.0.0", "0.1.2.3",
      "10.0.0.1", "10.255.255.254",
      "100.64.0.1", "100.127.255.254",
      "127.0.0.1", "127.1.2.3",
      "169.254.1.1", "169.254.254.254",
      "172.16.0.1", "172.31.255.254",
      "192.168.0.1", "192.168.255.254",
      "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
      "256.0.0.1", "1.2.3", "010.1.2.3", "2001:db8::1", "abc.local", "",
    ]) {
      expect(isValidPublicIpv4(invalid), invalid).toBe(false);
    }
  });

  test("accepts valid public IPv4 addresses including RFC 5737 test ranges and non-private boundaries", () => {
    for (const valid of [
      "1.1.1.1", "8.8.8.8", "100.63.255.255", "100.128.0.1",
      "172.15.255.255", "172.32.0.1", "192.0.2.7", "198.51.100.1", "203.0.113.7",
    ]) {
      expect(isValidPublicIpv4(valid), valid).toBe(true);
    }
  });
});

describe("SymmetricSrflxPredictor", () => {
  test("stays silent on EIM same-port observations", () => {
    vi.useFakeTimers();
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40000));
    predictor.observe(srflx(40000));
    predictor.observe(srflx(40000));
    vi.advanceTimersByTime(1000);

    expect(onPredict).not.toHaveBeenCalled();
  });

  test("predicts 16 interleaved ports for out-of-order 3-port EDM-Seq and rewrites raddr/rport", () => {
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40002));
    predictor.observe(srflx(40000));
    expect(onPredict).not.toHaveBeenCalled();
    predictor.observe(srflx(40001));

    expect(onPredict).toHaveBeenCalledOnce();
    const emitted = onPredict.mock.calls[0]![0] as RTCIceCandidateInit[];
    expect(candidatePorts(emitted)).toEqual([
      40003, 39999, 40004, 39998, 40005, 39997, 40006, 39996,
      40007, 39995, 40008, 39994, 40009, 39993, 40010, 39992,
    ]);
    expect(emitted[0]).toEqual({
      candidate: "candidate:842163049 1 udp 1677729535 203.0.113.7 40003 typ srflx raddr 0.0.0.0 rport 0 generation 0",
      sdpMid: "data",
      sdpMLineIndex: 0,
      usernameFragment: "gen1",
    });

    // At most once per ICE generation.
    predictor.observe(srflx(40003));
    expect(onPredict).toHaveBeenCalledOnce();
  });

  test("inserts raddr 0.0.0.0 rport 0 when missing from template and preserves stride > 1", () => {
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40006, { extra: "generation 0" }));
    predictor.observe(srflx(40000, { extra: "generation 0" }));
    predictor.observe(srflx(40003, { extra: "generation 0" }));

    expect(onPredict).toHaveBeenCalledOnce();
    const emitted = onPredict.mock.calls[0]![0] as RTCIceCandidateInit[];
    expect(candidatePorts(emitted)).toEqual([
      40009, 39997, 40012, 39994, 40015, 39991, 40018, 39988,
      40021, 39985, 40024, 39982, 40027, 39979, 40030, 39976,
    ]);
    expect(emitted[0]!.candidate).toBe(
      "candidate:842163049 1 udp 1677729535 203.0.113.7 40009 typ srflx raddr 0.0.0.0 rport 0 generation 0",
    );
  });

  test("fills skipped interior ports first on 3-port noisy drift with gap", () => {
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40004));
    predictor.observe(srflx(40000));
    predictor.observe(srflx(40001));

    expect(onPredict).toHaveBeenCalledOnce();
    const emitted = onPredict.mock.calls[0]![0] as RTCIceCandidateInit[];
    expect(candidatePorts(emitted)).toEqual([
      40002, 40003,
      40005, 39999, 40006, 39998, 40007, 39997, 40008, 39996,
      40009, 39995, 40010, 39994, 40011, 39993,
    ]);

    // Even-step drift: gcd(2, 4) = 2 -> interior 40004 first, then stride-2 interleaving.
    expect(predictSymmetricPorts([40006, 40000, 40002])).toEqual([
      40004,
      40008, 39998, 40010, 39996, 40012, 39994, 40014, 39992,
      40016, 39990, 40018, 39988, 40020, 39986, 40022,
    ]);
  });

  test("emits 16 bit-reversed stratified ports for 3-port tight CGNAT PBA", () => {
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40180));
    predictor.observe(srflx(40000));
    predictor.observe(srflx(40045));

    expect(onPredict).toHaveBeenCalledOnce();
    const ports = candidatePorts(onPredict.mock.calls[0]![0] as RTCIceCandidateInit[]);
    expect(ports).toHaveLength(16);
    expect(new Set(ports).size).toBe(16);
    for (const port of ports) {
      expect(port).toBeGreaterThanOrEqual(39984);
      expect(port).toBeLessThanOrEqual(40196);
      expect([40000, 40045, 40180]).not.toContain(port);
    }
    // Bit-reversed stratification puts midpoint first, then quarter points.
    expect(ports[0]).toBeGreaterThan(40070);
    expect(ports[0]).toBeLessThan(40110);
    expect(ports[1]).toBeLessThan(ports[0]!);
    expect(ports[2]).toBeGreaterThan(ports[0]!);
  });

  test("emits 0 candidates for 3-port wide random spread (> 256)", () => {
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(20000));
    predictor.observe(srflx(35000));
    predictor.observe(srflx(51000));
    predictor.observe(srflx(20001));
    expect(onPredict).not.toHaveBeenCalled();

    expect(predictSymmetricPorts([40000, 40100, 40257])).toEqual([]);
  });

  test("clamps predictions to valid ephemeral range 1024..65535", () => {
    const low = predictSymmetricPorts([1024, 1025, 1026]);
    expect(low).toHaveLength(16);
    expect(low[0]).toBe(1027);
    expect(Math.min(...low)).toBeGreaterThanOrEqual(1024);

    const high = predictSymmetricPorts([65533, 65534, 65535]);
    expect(high).toHaveLength(16);
    expect(high[0]).toBe(65532);
    expect(Math.max(...high)).toBeLessThanOrEqual(65535);
  });

  test("debounces 2-port observations for 250ms and caps at 12 ports", () => {
    vi.useFakeTimers();
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40001));
    predictor.observe(srflx(40000));
    vi.advanceTimersByTime(249);
    expect(onPredict).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onPredict).toHaveBeenCalledOnce();
    expect(candidatePorts(onPredict.mock.calls[0]![0] as RTCIceCandidateInit[])).toEqual([
      40002, 39999, 40003, 39998, 40004, 39997,
      40005, 39996, 40006, 39995, 40007, 39994,
    ]);

    // Late 3rd port in the same generation does not emit a second batch.
    predictor.observe(srflx(40002));
    expect(onPredict).toHaveBeenCalledOnce();

    // 2-port stride <= 4 preserves stride; stride 5..16 uses step 1 + interior; > 16 emits 0.
    expect(predictSymmetricPorts([40000, 40002])).toEqual([
      40004, 39998, 40006, 39996, 40008, 39994,
      40010, 39992, 40012, 39990, 40014, 39988,
    ]);
    const gap6 = predictSymmetricPorts([40000, 40006]);
    expect(gap6).toHaveLength(12);
    expect(gap6).toContain(40007);
    expect(gap6).toContain(39999);
    expect(gap6).toContain(40001);
    expect(predictSymmetricPorts([40000, 40017])).toEqual([]);
  });

  test("upgrades 2-port debounce cleanly when 3rd port arrives before 250ms", () => {
    vi.useFakeTimers();
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40000));
    predictor.observe(srflx(40001));
    vi.advanceTimersByTime(100);
    predictor.observe(srflx(40002));

    expect(onPredict).toHaveBeenCalledOnce();
    expect(onPredict.mock.calls[0]![0]).toHaveLength(16);

    vi.advanceTimersByTime(500);
    expect(onPredict).toHaveBeenCalledOnce();
  });

  test("retire() cancels pending debounce timer and prevents future emissions", () => {
    vi.useFakeTimers();
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40000));
    predictor.observe(srflx(40001));
    predictor.retire();
    vi.advanceTimersByTime(500);
    predictor.observe(srflx(40002));

    expect(onPredict).not.toHaveBeenCalled();
  });

  test("suppresses prediction for a generation when origin: 'linear' arrives", () => {
    vi.useFakeTimers();
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40000));
    predictor.observe(srflx(40001));
    predictor.observe(srflx(40005, { origin: "linear" }));
    vi.advanceTimersByTime(500);
    predictor.observe(srflx(40002));

    expect(onPredict).not.toHaveBeenCalled();
    expect(predictor.isGenerationActive("gen1")).toBe(false);
  });

  test("resets cleanly on ICE restart (new usernameFragment) and ignores stale ufrag", () => {
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    predictor.observe(srflx(40000, { ufrag: "gen1" }));
    predictor.observe(srflx(40001, { ufrag: "gen1" }));
    predictor.observe(srflx(40002, { ufrag: "gen1" }));
    expect(onPredict).toHaveBeenCalledOnce();

    // New ICE generation after restart.
    predictor.observe(srflx(50000, { ufrag: "gen2" }));
    predictor.observe(srflx(50001, { ufrag: "gen2" }));
    // Stale candidate from gen1 must not reset gen2.
    predictor.observe(srflx(40009, { ufrag: "gen1" }));
    predictor.observe(srflx(50002, { ufrag: "gen2" }));

    expect(onPredict).toHaveBeenCalledTimes(2);
    const second = onPredict.mock.calls[1]![0] as RTCIceCandidateInit[];
    expect(second[0]!.usernameFragment).toBe("gen2");
    expect(candidatePorts(second)[0]).toBe(50003);
  });

  test("groups observations by (publicIp, raddr) so distinct NICs behind one public IP never merge", () => {
    vi.useFakeTimers();
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    // Three EIM NICs behind one NAT public IP must NOT falsely look like symmetric NAT.
    predictor.observe(srflx(40000, { extra: "raddr 192.168.1.9 rport 50000 generation 0" }));
    predictor.observe(srflx(40002, { extra: "raddr 10.0.0.5 rport 50001 generation 0" }));
    predictor.observe(srflx(40004, { extra: "raddr 172.16.0.5 rport 50002 generation 0" }));
    vi.advanceTimersByTime(1000);
    expect(onPredict).not.toHaveBeenCalled();

    // An EIM NIC at a distant port must NOT corrupt an EDM-Seq NIC on the same public IP.
    const predictor2 = new SymmetricSrflxPredictor({ onPredict });
    predictor2.observe(srflx(50000, { extra: "raddr 192.168.1.9 rport 50000 generation 0" }));
    predictor2.observe(srflx(40000, { extra: "raddr 10.0.0.5 rport 50001 generation 0" }));
    predictor2.observe(srflx(40001, { extra: "raddr 10.0.0.5 rport 50001 generation 0" }));
    predictor2.observe(srflx(40002, { extra: "raddr 10.0.0.5 rport 50001 generation 0" }));

    expect(onPredict).toHaveBeenCalledOnce();
    const emitted = onPredict.mock.calls[0]![0] as RTCIceCandidateInit[];
    expect(candidatePorts(emitted).slice(0, 4)).toEqual([40003, 39999, 40004, 39998]);
  });

  test("ignores private IPs, non-srflx, non-UDP, component != 1, and low ports", () => {
    const onPredict = vi.fn();
    const predictor = new SymmetricSrflxPredictor({ onPredict });

    for (const ignored of [
      srflx(40000, { ip: "192.168.1.5" }),
      srflx(40001, { ip: "192.168.1.5" }),
      srflx(40002, { ip: "192.168.1.5" }),
      srflx(40000, { ip: "100.64.0.9" }),
      srflx(40001, { ip: "100.64.0.9" }),
      srflx(40002, { ip: "100.64.0.9" }),
      srflx(40000, { type: "host" }),
      srflx(40001, { type: "relay" }),
      srflx(40002, { proto: "tcp" }),
      srflx(40003, { component: 2 }),
      srflx(500),
      srflx(501),
      srflx(502),
    ]) {
      predictor.observe(ignored);
    }
    expect(onPredict).not.toHaveBeenCalled();
  });
});

describe("ChannelTransport Web-to-Web symmetric srflx integration", () => {
  test("injects local predicted candidates on 3 ordinary srflx without signaling changes and marks path predicted", async () => {
    vi.stubGlobal("RTCPeerConnection", MockPeer);
    const send = vi.fn();
    const transport = new ChannelTransport({
      polite: true, iceServers: [], send, receive: vi.fn(),
      connected: vi.fn(), roomData: vi.fn(), failed: vi.fn(),
    });
    const peer = transport.pc as unknown as MockPeer;
    const release = observeDebugConnection(transport.pc, {});
    try {
      transport.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen1") } });
      transport.signal({ candidate: srflx(40002) });
      transport.signal({ candidate: srflx(40000) });
      transport.signal({ candidate: srflx(40001) });

      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledTimes(19));
      const added = peer.addIceCandidate.mock.calls.map(([c]) => c!);
      expect(candidatePorts(added.slice(0, 3))).toEqual([40002, 40000, 40001]);
      expect(candidatePorts(added.slice(3))).toEqual([
        40003, 39999, 40004, 39998, 40005, 39997, 40006, 39996,
        40007, 39995, 40008, 39994, 40009, 39993, 40010, 39992,
      ]);
      // Zero extra signaling messages beyond the single SDP answer.
      expect(send).toHaveBeenCalledTimes(1);
      expect(remoteCandidateTraversalPath(transport.pc, {
        foundation: "842163049", address: "203.0.113.7", port: 40003, protocol: "udp",
      })).toBe("predicted");
    } finally {
      release();
      transport.close();
    }
  });

  test("retires pending 2-port debounce on connected, connectionState connected, and close", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", MockPeer);
    const make = () => new ChannelTransport({
      polite: true, iceServers: [], send: vi.fn(), receive: vi.fn(),
      connected: vi.fn(), roomData: vi.fn(), failed: vi.fn(),
    });

    // Case 1: iceConnectionState -> connected cancels debounce.
    const t1 = make();
    const p1 = t1.pc as unknown as MockPeer;
    try {
      t1.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen1") } });
      t1.signal({ candidate: srflx(40000) });
      t1.signal({ candidate: srflx(40001) });
      await vi.waitFor(() => expect(p1.addIceCandidate).toHaveBeenCalledTimes(2));

      p1.iceConnectionState = "connected";
      p1.oniceconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(500);
      expect(p1.addIceCandidate).toHaveBeenCalledTimes(2);
    } finally {
      t1.close();
    }

    // Case 2: connectionState -> connected cancels debounce.
    const t2 = make();
    const p2 = t2.pc as unknown as MockPeer;
    try {
      t2.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen1") } });
      t2.signal({ candidate: srflx(40000) });
      t2.signal({ candidate: srflx(40001) });
      await vi.waitFor(() => expect(p2.addIceCandidate).toHaveBeenCalledTimes(2));

      p2.connectionState = "connected";
      p2.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(500);
      expect(p2.addIceCandidate).toHaveBeenCalledTimes(2);
    } finally {
      t2.close();
    }

    // Case 3: close() cancels debounce.
    const t3 = make();
    const p3 = t3.pc as unknown as MockPeer;
    t3.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen1") } });
    t3.signal({ candidate: srflx(40000) });
    t3.signal({ candidate: srflx(40001) });
    await vi.waitFor(() => expect(p3.addIceCandidate).toHaveBeenCalledTimes(2));
    t3.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(p3.addIceCandidate).toHaveBeenCalledTimes(2);
  });

  test("cancels pending 2-port debounce on ICE restart and enforces LinearCandidateAdmission 16-candidate lifetime cap", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", MockPeer);
    const transport = new ChannelTransport({
      polite: true, iceServers: [], send: vi.fn(), receive: vi.fn(),
      connected: vi.fn(), roomData: vi.fn(), failed: vi.fn(),
    });
    const peer = transport.pc as unknown as MockPeer;
    try {
      // Case 1: ICE restart before 250ms debounce cancels gen1 prediction cleanly.
      transport.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen1") } });
      transport.signal({ candidate: srflx(40000, { ufrag: "gen1" }) });
      transport.signal({ candidate: srflx(40001, { ufrag: "gen1" }) });
      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledTimes(2));

      await vi.advanceTimersByTimeAsync(100);
      transport.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen2") } });
      await vi.waitFor(() => expect(peer.remoteDescription?.sdp).toContain("a=ice-ufrag:gen2"));
      await vi.advanceTimersByTimeAsync(300);
      // Stale gen1 timer was cancelled by syncGeneration("gen2").
      expect(peer.addIceCandidate).toHaveBeenCalledTimes(2);

      // Case 2: gen2 emits 12 predicted candidates after 250ms debounce, spending 12/16 lifetime slots.
      transport.signal({ candidate: srflx(50000, { ufrag: "gen2" }) });
      transport.signal({ candidate: srflx(50001, { ufrag: "gen2" }) });
      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledTimes(4));
      await vi.advanceTimersByTimeAsync(250);
      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledTimes(16));

      // Case 3: ICE restart to gen3 can admit only the remaining 4 slots of LinearCandidateAdmission (12 + 4 = 16).
      transport.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen3") } });
      transport.signal({ candidate: srflx(55000, { ufrag: "gen3" }) });
      transport.signal({ candidate: srflx(55001, { ufrag: "gen3" }) });
      transport.signal({ candidate: srflx(55002, { ufrag: "gen3" }) });
      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledTimes(16 + 3 + 4));
      const latest = peer.addIceCandidate.mock.calls.slice(16 + 3).map(([c]) => c!);
      expect(latest).toHaveLength(4);
      expect(latest.every(c => c.usernameFragment === "gen3")).toBe(true);
      expect(candidatePorts(latest)).toEqual([55003, 54999, 55004, 54998]);
    } finally {
      transport.close();
    }
  });

  test("suppresses local prediction when remote peer sends origin: 'linear'", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", MockPeer);
    const transport = new ChannelTransport({
      polite: true, iceServers: [], send: vi.fn(), receive: vi.fn(),
      connected: vi.fn(), roomData: vi.fn(), failed: vi.fn(),
    });
    const peer = transport.pc as unknown as MockPeer;
    try {
      transport.signal({ exchangeId: crypto.randomUUID(), description: { type: "offer", sdp: sdp("gen1") } });
      transport.signal({ candidate: srflx(40000) });
      transport.signal({ candidate: srflx(40001) });
      transport.signal({ candidate: srflx(40009, { origin: "linear" }) });
      await vi.waitFor(() => expect(peer.addIceCandidate).toHaveBeenCalledTimes(3));

      await vi.advanceTimersByTimeAsync(500);
      expect(peer.addIceCandidate).toHaveBeenCalledTimes(3);
    } finally {
      transport.close();
    }
  });
});
