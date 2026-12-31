import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { BrowserEncodingProducer } from "../src/client/media/browser-encoding-producer";
import { BrowserEncodingPool } from "../src/client/media/browser-encoding-pool";
import type { BrowserEncodingOutput } from "../src/client/media/browser-encoding-output";
import { applyVideoCaptureProfile, configureVideoSender, QUALITY_PROFILES, screenVideoCeiling, type VideoSenderProfile } from "../src/client/media/quality";

vi.mock("../src/client/media/quality", async (original) => ({
  ...await original<typeof import("../src/client/media/quality")>(),
  applyVideoCaptureProfile: vi.fn(async () => undefined),
  configureVideoSender: vi.fn(async () => undefined),
}));

class Track extends EventTarget {
  readonly id = "capture";
  enabled = true;
  readyState = "live";
  contentHint = "motion";
  readonly stop = vi.fn(() => { this.readyState = "ended"; });
  clone() { return new Track(); }
}

class Connection {
  static instances: Connection[] = [];
  connectionState = "connecting";
  onconnectionstatechange: (() => void) | null = null;
  onicecandidate: ((event: { candidate: RTCIceCandidate }) => void) | null = null;
  readonly addIceCandidate = vi.fn(async (_candidate: RTCIceCandidateInit) => undefined);
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  readonly close = vi.fn(() => { this.connectionState = "closed"; });
  private frames!: ReadableStreamDefaultController<RTCEncodedVideoFrame>;
  private parameters = { encodings: [{}] } as RTCRtpSendParameters;
  readonly getStats = vi.fn(async () => new Map<string, object>([
    ["video", { type: "outbound-rtp", kind: "video", mediaSourceId: "source", framesEncoded: 100 }],
    ["source", { type: "media-source", trackIdentifier: "capture" }],
  ]) as unknown as RTCStatsReport);
  readonly sender = {
    getParameters: () => structuredClone(this.parameters),
    setParameters: vi.fn(async (parameters: RTCRtpSendParameters) => { this.parameters = structuredClone(parameters); }),
    createEncodedStreams: () => ({
      readable: new ReadableStream<RTCEncodedVideoFrame>({ start: controller => { this.frames = controller; } }),
      writable: new WritableStream<RTCEncodedVideoFrame>(),
    }),
  };
  constructor() { Connection.instances.push(this); }
  addTransceiver() { return { sender: this.sender, setCodecPreferences() {} }; }
  async createOffer() { return { type: "offer" as const, sdp: "offer" }; }
  async createAnswer() { return { type: "answer" as const, sdp: "answer" }; }
  async setLocalDescription(value: RTCSessionDescriptionInit) { this.localDescription = value; }
  async setRemoteDescription(value: RTCSessionDescriptionInit) { this.remoteDescription = value; }
  state(value: string) { this.connectionState = value; this.onconnectionstatechange?.(); }
  async frame(bytes = 1, type: RTCEncodedVideoFrame["type"] = "delta") {
    this.frames.enqueue({ type, data: new ArrayBuffer(bytes) } as RTCEncodedVideoFrame);
    await vi.advanceTimersByTimeAsync(0);
  }
}

const producers: BrowserEncodingProducer[] = [];
function createProducer(codec: RTCRtpCodec = { mimeType: "video/VP8", clockRate: 90000 },
  profile: VideoSenderProfile = QUALITY_PROFILES["1080p30"]) {
  const source = new Track();
  const failed = vi.fn();
  const producer = new BrowserEncodingProducer(source as unknown as MediaStreamTrack,
    profile, codec, vi.fn(), failed);
  producers.push(producer);
  return { producer, source, failed };
}

beforeEach(async () => {
  vi.clearAllMocks();
  const actual = await vi.importActual<typeof import("../src/client/media/quality")>("../src/client/media/quality");
  vi.mocked(configureVideoSender).mockReset().mockImplementation(actual.configureVideoSender);
  vi.useFakeTimers();
  Connection.instances = [];
  vi.stubGlobal("RTCPeerConnection", Connection);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("document", { createElement: () => ({ pause() {}, play: async () => undefined }) });
});

afterEach(async () => {
  for (const producer of producers.splice(0)) producer.dispose();
  await vi.runAllTimersAsync();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Browser encoding producer startup", () => {
  it("changes the shared sender's budget and preference without reapplying capture limits", async () => {
    const profile = QUALITY_PROFILES["1080p30"];
    const { producer } = createProducer(undefined, profile);
    await producer.start();
    const send = Connection.instances[0];
    const limited = { ...profile, maxBitrate: 2_000_000 };
    await producer.update(limited, limited.maxBitrate);
    expect(send.sender.getParameters().encodings[0].maxBitrate).toBe(limited.maxBitrate);
    await producer.update({ ...limited, degradationPreference: "maintain-resolution" }, limited.maxBitrate);
    expect(send.sender.getParameters().degradationPreference).toBe("maintain-resolution");
    expect(applyVideoCaptureProfile).toHaveBeenCalledOnce();
    await producer.update({ ...limited, maxFramerate: 60 }, limited.maxBitrate);
    expect(applyVideoCaptureProfile).toHaveBeenCalledTimes(2);
    expect(send.sender.getParameters().encodings[0].maxFramerate).toBe(60);
  });

  it("reapplies the old capture ceiling if the sender rejects a resize after capture accepted it", async () => {
    const { producer } = createProducer();
    await producer.start();
    const send = Connection.instances[0];
    send.sender.setParameters.mockRejectedValueOnce(new Error("encoder refused"));
    await expect(producer.update(QUALITY_PROFILES["720p30"], 2_000_000)).rejects.toThrow("encoder refused");
    await producer.update(QUALITY_PROFILES["1080p30"], 5_000_000);
    expect(vi.mocked(applyVideoCaptureProfile).mock.calls.map(([, profile]) => profile.resolution.height))
      .toEqual([1080, 720, 1080]);
    expect(send.sender.getParameters().encodings[0].maxBitrate).toBe(5_000_000);
  });

  it("restores a partially applied bitrate without reconfiguring the capture", async () => {
    const { producer } = createProducer();
    await producer.start();
    const { sender } = Connection.instances[0];
    const write = sender.setParameters.getMockImplementation()!;
    sender.setParameters.mockImplementationOnce(async parameters => {
      parameters.encodings[0].maxBitrate = 3_000_000;
      await write(parameters);
    });
    const profile = QUALITY_PROFILES["1080p30"];
    await expect(producer.update(profile, 2_000_000)).rejects.toThrow("capture_quality_unsupported");
    expect(sender.getParameters().encodings[0].maxBitrate).toBe(3_000_000);
    await producer.update(profile, profile.maxBitrate);
    expect(sender.getParameters().encodings[0].maxBitrate).toBe(profile.maxBitrate);
    expect(applyVideoCaptureProfile).toHaveBeenCalledOnce();
  });

  it("resizes a shared picture without a new bitrate or another capture request", async () => {
    const { producer, failed } = createProducer();
    await producer.start();
    const send = Connection.instances[0];
    let size = { width: 2560, height: 1440 };
    Object.assign(producer.track!, { getSettings: () => size });
    Object.assign(send.sender, { track: producer.track });
    const report = async () => { await producer.report(); await vi.advanceTimersByTimeAsync(0); };
    await report();
    expect(send.sender.getParameters().encodings[0].scaleResolutionDownBy).toBe(4 / 3);
    size = { width: 1920, height: 1080 };
    await report();
    expect(send.sender.getParameters().encodings[0].scaleResolutionDownBy).toBe(1);
    await report();
    expect(send.sender.setParameters).toHaveBeenCalledTimes(3);
    expect(applyVideoCaptureProfile).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  });

  it("rejects an ignored effective budget and retries the same request without changing source intent", async () => {
    const { producer } = createProducer();
    await producer.start();
    for (const connection of Connection.instances) connection.state("connected");
    const send = Connection.instances[0];
    send.sender.setParameters.mockImplementationOnce(async () => {});
    await expect(producer.update(QUALITY_PROFILES["1080p30"], 2_000_000)).rejects.toThrow("capture_quality_unsupported");
    expect(send.sender.getParameters().encodings[0].maxBitrate).toBe(5_000_000);
    await producer.update(QUALITY_PROFILES["1080p30"], 2_000_000);
    expect(send.sender.getParameters().encodings[0].maxBitrate).toBe(2_000_000);
    expect(applyVideoCaptureProfile).toHaveBeenCalledOnce();
    expect(send.close).not.toHaveBeenCalled();
  });

  it("settles a pending parameter update when its producer retires", async () => {
    const { producer, failed } = createProducer();
    await producer.start();
    for (const connection of Connection.instances) connection.state("connected");
    const send = Connection.instances[0];
    send.sender.setParameters.mockImplementationOnce(() => new Promise(() => {}));
    const updating = producer.update(QUALITY_PROFILES["1080p30"], 2_000_000);
    const rejected = expect(updating).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    producer.dispose();
    await rejected;
    expect(failed).not.toHaveBeenCalled();
  });

  const localAnswer = (codec: string, fmtp = "") => ({ type: "answer" as const, sdp: [
    "v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0",
    "m=video 9 UDP/TLS/RTP/SAVPF 96", "c=IN IP4 0.0.0.0", "a=recvonly",
    `a=rtpmap:96 ${codec}/90000`, ...(fmtp ? [`a=fmtp:96 ${fmtp}`] : []), "",
  ].join("\r\n") });

  it.each([
    ["VP8", ""],
    ["H264", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"],
  ])("initializes only the local %s answer from its existing budget", async (name, fmtp) => {
    const codec = Object.freeze({ mimeType: `video/${name}`, clockRate: 90000, sdpFmtpLine: fmtp });
    vi.spyOn(Connection.prototype, "createAnswer").mockResolvedValue(localAnswer(name, fmtp));
    const { producer } = createProducer(codec);
    await producer.start(3_333_999);
    const [send, receive] = Connection.instances;
    const answer = receive.localDescription!;
    expect(answer.sdp).toContain("x-google-start-bitrate=3333");
    if (fmtp) expect(answer.sdp).toContain(fmtp);
    expect(send.remoteDescription).toBe(answer);
    expect(send.localDescription!.sdp).not.toContain("x-google-start-bitrate");
    expect(codec.sdpFmtpLine).toBe(fmtp);

    await producer.update(QUALITY_PROFILES["1080p30"], 400_000);
    expect(vi.mocked(configureVideoSender).mock.lastCall![1].maxBitrate).toBe(400_000);
    await producer.update(QUALITY_PROFILES["1080p30"], 5_000_000);
    expect(vi.mocked(configureVideoSender).mock.lastCall![1].maxBitrate).toBe(5_000_000);
    expect(applyVideoCaptureProfile).toHaveBeenCalledOnce();
    expect(Connection.instances).toHaveLength(2);
    expect(send.close).not.toHaveBeenCalled();
    expect(receive.close).not.toHaveBeenCalled();
    expect(receive.localDescription).toBe(answer);
    expect(Connection.prototype.createAnswer).toHaveBeenCalledOnce();
  });

  it.each([0, 999])("does not invent a starting rate for budget %s", async (budget) => {
    const answer = localAnswer("VP8");
    vi.spyOn(Connection.prototype, "createAnswer").mockResolvedValue(answer);
    const { producer } = createProducer();
    await producer.start(budget);
    expect(Connection.instances[1].localDescription).toBe(answer);
  });

  it("bounds the start hint by the Host ceiling without duplicating an existing hint", async () => {
    vi.spyOn(Connection.prototype, "createAnswer").mockResolvedValue(localAnswer("VP8", "x-google-start-bitrate=300"));
    const { producer } = createProducer();
    await producer.start(7_000_000);
    const sdp = Connection.instances[1].localDescription!.sdp!;
    expect(sdp).toContain("a=fmtp:96 x-google-start-bitrate=5000\r\n");
    expect(sdp.match(/x-google-start-bitrate=/g)).toHaveLength(1);
  });

  it.each([QUALITY_PROFILES["1080p30"], screenVideoCeiling(QUALITY_PROFILES["1080p30"])])(
    "protects first publication and restores its video profile %j", async (profile) => {
    const actual = await vi.importActual<typeof import("../src/client/media/quality")>("../src/client/media/quality");
    vi.mocked(configureVideoSender).mockImplementation(actual.configureVideoSender);
    const { producer } = createProducer(undefined, profile);
    await producer.start();
    for (const connection of Connection.instances) connection.state("connected");
    const send = Connection.instances[0];
    const preference = () => send.sender.getParameters().degradationPreference;
    const report = async () => { await producer.report(); await vi.advanceTimersByTimeAsync(0); };

    for (let i = 0; i < 10; i++) await send.frame();
    await report();
    expect(preference()).toBe("maintain-resolution");

    producer.beginOutput();
    producer.setPaused(true);
    for (let i = 0; i < 5; i++) await send.frame();
    producer.setPaused(false);
    await send.frame(0);
    for (let i = 0; i < 4; i++) await send.frame();
    await report();
    expect(preference()).toBe("maintain-resolution");

    // Another child's attachment must not restart this producer's protection.
    producer.beginOutput();
    await send.frame();
    await report();
    expect(preference()).toBe("degradationPreference" in profile ? profile.degradationPreference : undefined);
    producer.beginOutput();
    await report();
    expect(preference()).toBe("degradationPreference" in profile ? profile.degradationPreference : undefined);
    expect(send.sender.getParameters().encodings[0]).toMatchObject({ maxFramerate: profile.maxFramerate, maxBitrate: profile.maxBitrate });
  });

  it.each([
    ["maintain-resolution", "detail"], ["balanced", "motion"], ["maintain-framerate", "motion"],
  ] as const)("clones a display with the hint of %s and keeps it through start-up", async (degradationPreference, hint) => {
    const getSettings = () => ({ displaySurface: "monitor" });
    const source = Object.assign(new Track(), { getSettings, clone: () => Object.assign(new Track(), { getSettings }) });
    // Let the producer's own sender configuration reach the cloned track.
    vi.spyOn(Connection.prototype, "addTransceiver").mockImplementation(function (this: Connection, ...args: unknown[]) {
      return { sender: Object.assign(this.sender, { track: args[0] }), setCodecPreferences() {} };
    });
    const producer = new BrowserEncodingProducer(source as unknown as MediaStreamTrack,
      { ...QUALITY_PROFILES["1080p30"], degradationPreference, displaySource: true }, { mimeType: "video/VP8", clockRate: 90000 }, vi.fn(), vi.fn());
    producers.push(producer);
    await producer.start();
    expect(producer.track!.contentHint).toBe(hint);
    // Start-up protection holds resolution on the sender, never on the hint.
    expect(Connection.instances[0].sender.getParameters().degradationPreference).toBe("maintain-resolution");
    expect(source.contentHint).toBe("motion");
  });

  it.each(["queued", "active"])("keeps the producer after a %s candidate rejection", async (phase) => {
    const { producer, failed } = createProducer();
    const starting = producer.start();
    const [send, receive] = Connection.instances;
    const candidate = { candidate: "candidate:1 1 udp 1 127.0.0.1 9000 typ host" } as RTCIceCandidate;
    receive!.addIceCandidate.mockRejectedValueOnce(new DOMException("Rejected candidate", "OperationError"));
    if (phase === "queued") send!.onicecandidate?.({ candidate });
    await starting;
    for (const connection of Connection.instances) connection.state("connected");
    if (phase === "active") send!.onicecandidate?.({ candidate });
    const valid = { candidate: "candidate:2 1 udp 1 127.0.0.1 9001 typ host" } as RTCIceCandidate;
    send!.onicecandidate?.({ candidate: valid });
    await vi.advanceTimersByTimeAsync(0);
    expect(receive!.addIceCandidate).toHaveBeenCalledWith(valid);
    expect(failed).not.toHaveBeenCalled();
    expect(Connection.instances.every(connection => connection.close.mock.calls.length === 0)).toBe(true);
    expect(producer.track?.readyState).toBe("live");
    producer.dispose();
    const report = JSON.parse(await exportBrowserDebug());
    const ice = report.events.find((record: { event: string; details: { producerId?: string; role?: string } }) =>
      record.event === "ice-progress" && record.details.producerId === producer.id && record.details.role === "pool-local-receiver");
    expect(ice?.details).toMatchObject({ lifecycle: "retired", progress: {
      remoteDescription: { received: { descriptions: 1 }, submitted: { descriptions: 1 }, resolved: { descriptions: 1 } },
      remoteTrickle: { ordinary: { received: 2, submitted: 2, resolved: 1, rejected: 1 } },
    } });
  });

  it.each([false, true])("retires a stuck local transport once (one side connected: %s)", async (oneSide) => {
    const { producer, source, failed } = createProducer();
    await producer.start();
    const input = producer.track as unknown as Track;
    if (oneSide) Connection.instances[0]!.state("connected");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(failed).toHaveBeenCalledOnce();
    expect(Connection.instances.every((connection) => connection.close.mock.calls.length === 1)).toBe(true);
    expect(input.stop).toHaveBeenCalledOnce();
    expect(source.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(failed).toHaveBeenCalledOnce();
  });

  it.each([true, false])("keeps the startup deadline through the final queued candidate (stalled=%s)", async stalled => {
    const { producer, source, failed } = createProducer();
    const starting = producer.start().then(() => "ready", error => error.name);
    const [send, receive] = Connection.instances;
    let finish!: () => void;
    send!.addIceCandidate.mockResolvedValueOnce(undefined).mockImplementationOnce(() =>
      new Promise<undefined>(resolve => { finish = () => resolve(undefined); }));
    const local = receive!.setLocalDescription.bind(receive);
    vi.spyOn(receive!, "setLocalDescription").mockImplementation(async description => {
      await local(description);
      for (const port of [9000, 9001]) receive!.onicecandidate?.({
        candidate: { candidate: `candidate:1 1 udp 1 127.0.0.1 ${port} typ host` } as RTCIceCandidate,
      });
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(send!.addIceCandidate).toHaveBeenCalledTimes(2);
    for (const connection of Connection.instances) connection.state("connected");
    if (!stalled) finish();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(failed).toHaveBeenCalledTimes(stalled ? 1 : 0);
    expect(await starting).toBe(stalled ? "AbortError" : "ready");
    if (stalled) finish();
    expect(source.stop).not.toHaveBeenCalled();
  });

  it("keeps a connected producer without requiring frames from a quiet or paused source", async () => {
    const { producer, failed } = createProducer();
    await producer.start();
    producer.setPaused(true);
    for (const connection of Connection.instances) connection.state("connected");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(failed).not.toHaveBeenCalled();
    expect(producer.track?.readyState).toBe("live");
  });

  it("cancels startup when retired and does not fail its replacement", async () => {
    const old = createProducer();
    await old.producer.start();
    old.producer.dispose();
    // Let the two final RTC reports settle without advancing the startup deadline.
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    const next = createProducer();
    await next.producer.start();
    for (const connection of Connection.instances.slice(2)) connection.state("connected");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(old.failed).not.toHaveBeenCalled();
    expect(next.failed).not.toHaveBeenCalled();
    expect(next.producer.track?.readyState).toBe("live");
  });

  it("releases a pending stats wait when retired without failing the producer", async () => {
    const { producer, source, failed } = createProducer();
    await producer.start();
    Connection.instances[0].getStats.mockReturnValueOnce(new Promise(() => {}));
    let outcome = "pending";
    void producer.report().then(() => { outcome = "resolved"; }, error => { outcome = error.name; });
    producer.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("AbortError");
    expect(failed).not.toHaveBeenCalled();
    expect(source.stop).not.toHaveBeenCalled();
  });

  it("keeps the pool sampling after retiring a producer with pending stats", async () => {
    vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8", clockRate: 90_000 }] }) });
    const pool = new BrowserEncodingPool();
    const addMember = (source: Track) => {
      const getStats = vi.fn(async () => new Map([
        ["video", { type: "outbound-rtp", kind: "video", codecId: "codec", targetBitrate: 2_000_000 }],
        ["codec", { type: "codec", mimeType: "video/VP8", clockRate: 90_000 }],
      ]) as unknown as RTCStatsReport);
      const output = { snapshot: () => ({ frames: 0 }), select: vi.fn(), cancelSelection: vi.fn(() => true), passthrough: vi.fn() } as unknown as BrowserEncodingOutput;
      const fatal = vi.fn();
      const handle = pool.create(source as unknown as MediaStreamTrack, { getStats, getParameters: () => ({ encodings: [{}] }) } as unknown as RTCRtpSender,
        { connectionState: "connected", getStats } as unknown as RTCPeerConnection, QUALITY_PROFILES["1080p30"],
        output, async () => true, async () => undefined, fatal)!;
      return { handle, getStats, fatal };
    };
    try {
      const retiringSource = Object.assign(new Track(), { kind: "video" });
      const healthySource = Object.assign(new Track(), { kind: "video" });
      const retiredA = addMember(retiringSource), retiredB = addMember(retiringSource);
      const healthy = addMember(healthySource), healthyPeer = addMember(healthySource);
      await vi.advanceTimersByTimeAsync(500);
      Connection.instances[0].getStats.mockReturnValueOnce(new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(500);
      expect(Connection.instances[0].getStats).toHaveBeenCalledOnce();
      retiredA.handle.dispose();
      retiredB.handle.dispose();
      await vi.advanceTimersByTimeAsync(500);
      expect(healthy.getStats).toHaveBeenCalledTimes(3);
      expect(healthy.fatal).not.toHaveBeenCalled();
      expect(healthyPeer.fatal).not.toHaveBeenCalled();
      expect(Connection.instances[0].close).toHaveBeenCalledOnce();
      expect(Connection.instances[2].close).not.toHaveBeenCalled();
    } finally { pool.dispose(); }
  });

  it.each(["resolve", "reject"] as const)("a shared key already delivered settles waiting recovery before a late %s", async outcome => {
    const { producer, failed } = createProducer();
    await producer.start();
    const send = Connection.instances[0];
    const write = send.sender.setParameters.mockClear();
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finish = () => outcome === "resolve" ? resolve() : reject(new Error("late key rejection"));
    }));
    const first = producer.requestKey();
    await vi.advanceTimersByTimeAsync(0);
    const siblings = Array.from({ length: 7 }, () => producer.requestKey());
    await send.frame(1, "key");
    finish();
    await Promise.all([first, ...siblings]);
    expect(failed).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();
    await producer.requestKey();
    expect(write).toHaveBeenCalledTimes(2);
  });


  it.each(["later recovery", "changed budget"] as const)("a delivered key does not consume a %s", async mode => {
    const { producer } = createProducer();
    await producer.start();
    const send = Connection.instances[0];
    const write = send.sender.setParameters.mockClear();
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = producer.requestKey();
    await vi.advanceTimersByTimeAsync(0);
    const update = mode === "changed budget" ? producer.update(QUALITY_PROFILES["1080p30"], 2_000_000) : undefined;
    const next = producer.requestKey();
    await send.frame(1, "key");
    const later = mode === "later recovery" ? producer.requestKey() : undefined;
    finish();
    await Promise.all([first, update, next, later]);
    expect(write).toHaveBeenCalledTimes(update ? 3 : 2);
  });

  it("drops a queued key request if every reader paused before dispatch", async () => {
    const { producer, failed } = createProducer();
    await producer.start();
    const write = Connection.instances[0].sender.setParameters.mockClear();
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = producer.requestKey();
    await vi.advanceTimersByTimeAsync(0);
    const queued = producer.requestKey();
    producer.setPaused(true);
    finish();
    await Promise.all([first, queued]);
    expect(write).toHaveBeenCalledOnce();
    producer.setPaused(false);
    await producer.requestKey();
    expect(write).toHaveBeenCalledTimes(2);
    expect(failed).not.toHaveBeenCalled();
  });

  it("keeps recovery requested after a key request reaches the encoder", async () => {
    const { producer } = createProducer();
    await producer.start();
    const send = Connection.instances[0];
    send.sender.setParameters.mockClear();
    let finish!: () => void;
    send.sender.setParameters.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = producer.requestKey();
    await vi.advanceTimersByTimeAsync(0);
    expect(send.sender.setParameters).toHaveBeenCalledOnce();
    const next = producer.requestKey();
    finish();
    await Promise.all([first, next]);
    expect(send.sender.setParameters).toHaveBeenCalledTimes(2);
  });

  it("keeps key requests on each side of a queued budget change", async () => {
    const { producer } = createProducer();
    await producer.start();
    const send = Connection.instances[0];
    send.sender.setParameters.mockClear();
    const first = producer.requestKey();
    const update = producer.update(QUALITY_PROFILES["1080p30"], 2_000_000);
    const next = producer.requestKey();
    await Promise.all([first, update, next, producer.requestKey()]);
    expect(send.sender.setParameters).toHaveBeenCalledTimes(3);
    expect(send.sender.setParameters.mock.calls.map(([p]) => p.encodings[0].maxBitrate))
      .toEqual([5_000_000, 2_000_000, 2_000_000]);
  });

  it("routes keyframe request failure through the producer owner, not the outgoing connection", async () => {
    const { producer, source, failed } = createProducer();
    await producer.start();
    for (const connection of Connection.instances) connection.state("connected");
    Connection.instances[0].sender.setParameters.mockRejectedValueOnce(new Error("Encoder failed"));

    await expect(producer.requestKey()).resolves.toBeUndefined();
    expect(failed).toHaveBeenCalledOnce();
    expect(producer.track).toBeNull();
    expect(source.stop).not.toHaveBeenCalled();
  });

  it("ignores a keyframe request during ordinary recovery after the producer has retired", async () => {
    const { producer, failed } = createProducer();
    await producer.start();
    Connection.instances[0].state("failed");
    expect(failed).toHaveBeenCalledOnce();

    await expect(producer.requestKey()).resolves.toBeUndefined();
    expect(failed).toHaveBeenCalledOnce();
  });
});
