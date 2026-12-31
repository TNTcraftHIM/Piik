import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createVoiceAudioContext, MicrophoneInput, VOICE_INPUT_SAMPLE_RATE,
} from "../src/client/media/microphone-input";
import {
  RNNOISE_FRAME_SIZE, RNNOISE_PROCESSOR, RnnoiseFramer, rnnoisePrimingQuanta,
} from "../src/client/media/rnnoise-frame";

const WASM_PATH = resolve("src/client/media/rnnoise.wasm");
const EXPECTED_WASM_BYTES = 1_440_118;
const EXPECTED_WASM_SHA256 = "4f513a50613de74378331237886138eab52fa2650e8b1a41eb587d932d9b8850";

afterEach(() => vi.unstubAllGlobals());

describe("RNNoise framing", () => {
  it.each([128, 256, 480, 512, 960])("keeps continuous sample-exact output without zero holes for quantum size %i", quantumSize => {
    const framer = new RnnoiseFramer();
    const delayQuanta = rnnoisePrimingQuanta(quantumSize);
    const delaySamples = delayQuanta * quantumSize;
    const totalQuanta = 200;
    const sent: number[] = [];
    const received: number[] = [];
    let nextValue = 1;

    for (let q = 0; q < totalQuanta; q++) {
      const input = new Float32Array(quantumSize);
      const output = new Float32Array(quantumSize);
      output.fill(-999);
      for (let i = 0; i < quantumSize; i++) { input[i] = nextValue; sent.push(nextValue++); }
      framer.process(input, output, (src, dst) => dst.set(src));
      for (let i = 0; i < quantumSize; i++) received.push(output[i]!);
    }

    for (let i = 0; i < delaySamples; i++) expect(received[i]).toBe(0);
    for (let i = delaySamples; i < received.length; i++) {
      expect(received[i]).toBe(sent[i - delaySamples]);
    }
  });

  it("adds zero framing delay when the render quantum matches 480 samples", () => {
    const framer = new RnnoiseFramer();
    const input = new Float32Array(RNNOISE_FRAME_SIZE).fill(0.25);
    const output = new Float32Array(RNNOISE_FRAME_SIZE);
    expect(rnnoisePrimingQuanta(RNNOISE_FRAME_SIZE)).toBe(0);
    framer.process(input, output, (src, dst) => dst.set(src));
    expect(output[0]).toBe(0.25);
    expect(output[RNNOISE_FRAME_SIZE - 1]).toBe(0.25);
  });
});

describe("RNNoise v0.2 WASM and worklet processor", () => {
  const wasmBytes = readFileSync(WASM_PATH);

  it("ships the exact pinned official jitsi/rnnoise-wasm v0.2 binary", () => {
    expect(wasmBytes.byteLength).toBe(EXPECTED_WASM_BYTES);
    expect(createHash("sha256").update(wasmBytes).digest("hex")).toBe(EXPECTED_WASM_SHA256);
  });

  it.each([128, 480])("runs real RNNoise v0.2 inference in the worklet processor at %i-sample quanta without startup holes", async quantumSize => {
    type ProcessorCtor = new (options?: AudioWorkletNodeOptions) => {
      port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
      process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
    };
    let registeredName = "";
    let RegisteredProcessor: ProcessorCtor | null = null;
    class FakeAudioWorkletProcessor {
      port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: vi.fn(), close: vi.fn() };
    }
    vi.stubGlobal("AudioWorkletProcessor", FakeAudioWorkletProcessor);
    vi.stubGlobal("registerProcessor", (name: string, ctor: ProcessorCtor) => {
      registeredName = name;
      RegisteredProcessor = ctor;
    });
    vi.resetModules();
    await import("../src/client/media/rnnoise-worklet");
    expect(registeredName).toBe(RNNOISE_PROCESSOR);
    expect(RegisteredProcessor).not.toBeNull();

    const wasmModule = new WebAssembly.Module(wasmBytes);
    const processor = new RegisteredProcessor!({ processorOptions: { wasmModule } });
    expect(processor.port.postMessage).toHaveBeenCalledWith("ready");

    // Feed a speech-band harmonic signal (300 + 700 + 1300 Hz) so VAD stays active and check zero startup holes.
    const quantaCount = Math.ceil((48_000 * 0.6) / quantumSize);
    const priming = rnnoisePrimingQuanta(quantumSize);
    let started = false;
    let zeroQuantaAfterStart = 0;
    let sampleIndex = 0;
    for (let q = 0; q < quantaCount; q++) {
      const input = new Float32Array(quantumSize);
      const output = new Float32Array(quantumSize);
      for (let i = 0; i < quantumSize; i++, sampleIndex++) {
        input[i] = 0.08 * (
          Math.sin(2 * Math.PI * 300 * sampleIndex / 48_000) +
          Math.sin(2 * Math.PI * 700 * sampleIndex / 48_000) +
          Math.sin(2 * Math.PI * 1300 * sampleIndex / 48_000)
        );
      }
      expect(processor.process([[input]], [[output]])).toBe(true);
      let peak = 0;
      for (let i = 0; i < quantumSize; i++) {
        expect(Number.isFinite(output[i])).toBe(true);
        const a = Math.abs(output[i]!);
        if (a > peak) peak = a;
      }
      if (!started && q >= priming && peak > 0.01) started = true;
      else if (started && peak < 1e-6) zeroQuantaAfterStart++;
    }
    expect(started).toBe(true);
    expect(zeroQuantaAfterStart).toBe(0);

    // Feed steady broadband noise and verify strong attenuation (>15 dB).
    let seed = 0x12345678;
    const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) / 0x100000000) * 2 - 1; };
    let inPower = 0, outPower = 0;
    const noiseQuanta = Math.ceil((48_000 * 0.5) / quantumSize);
    for (let q = 0; q < noiseQuanta; q++) {
      const input = new Float32Array(quantumSize);
      const output = new Float32Array(quantumSize);
      for (let i = 0; i < quantumSize; i++) input[i] = rand() * 0.04;
      processor.process([[input]], [[output]]);
      if (q > Math.ceil(noiseQuanta / 2)) {
        for (let i = 0; i < quantumSize; i++) {
          inPower += input[i]! * input[i]!;
          outPower += output[i]! * output[i]!;
        }
      }
    }
    const attenuationDb = 10 * Math.log10((inPower + 1e-12) / (outPower + 1e-12));
    expect(attenuationDb).toBeGreaterThan(15);

    processor.port.onmessage!({ data: "close" });
    expect(processor.port.close).toHaveBeenCalledOnce();
    expect(processor.process([[new Float32Array(quantumSize)]], [[new Float32Array(quantumSize)]])).toBe(false);
  });
});

class MockWorkletNode {
  static nodes: MockWorkletNode[] = [];
  port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null as ((event: { data: unknown }) => void) | null };
  connect = vi.fn();
  disconnect = vi.fn();
  onprocessorerror: (() => void) | null = null;
  constructor(_context: unknown, readonly name: string, readonly options: AudioWorkletNodeOptions) {
    MockWorkletNode.nodes.push(this);
  }
}

function makeMicrophone(renderQuantumSize = 128) {
  MockWorkletNode.nodes = [];
  vi.stubGlobal("AudioWorkletNode", MockWorkletNode);
  const makeNode = () => ({ channelCount: 1, channelCountMode: "max", connect: vi.fn(), disconnect: vi.fn() });
  const track = (id: string) => ({ id, kind: "audio", readyState: "live", enabled: true, contentHint: "", onended: null as (() => void) | null, stop: vi.fn() });
  const initialTrack = track("mic-in-1");
  const outTrack = track("mic-out");
  const captured = { getAudioTracks: () => [initialTrack], getTracks: () => [initialTrack] } as unknown as MediaStream;
  const outStream = { getAudioTracks: () => [outTrack], getTracks: () => [outTrack] } as unknown as MediaStream;
  const gain = { ...makeNode(), gain: { value: 1, setTargetAtTime: vi.fn() } };
  const destination = { ...makeNode(), stream: outStream };
  const analyser = { ...makeNode(), fftSize: 0, getFloatTimeDomainData: (s: Float32Array) => s.fill(0) };
  const addModule = vi.fn(async () => {});
  const context = {
    state: "running", sampleRate: VOICE_INPUT_SAMPLE_RATE, baseLatency: 0.01, renderQuantumSize, currentTime: 0,
    audioWorklet: { addModule },
    createGain: () => gain, createAnalyser: () => analyser,
    createMediaStreamSource: vi.fn(makeNode),
    createMediaStreamDestination: () => destination,
    close: vi.fn(async () => {}),
  };
  vi.stubGlobal("AudioContext", Object.assign(function FakeCtx() {}, { prototype: { audioWorklet: {} } }));
  const input = new MicrophoneInput(captured, context as unknown as AudioContext, 1, () => undefined, vi.fn());
  return { input, captured, initialTrack, outTrack, gain, context, addModule, track };
}

describe("voice AudioContext hints and runtime suppression lifecycle", () => {
  it("reports a lost replacement as a device failure and keeps the current microphone", async () => {
    const { input, initialTrack, track, context } = makeMicrophone();
    const replacement = track("replacement");
    replacement.readyState = "ended";
    const next = { getAudioTracks: () => [replacement] } as unknown as MediaStream;
    try {
      await expect(input.configure(next, false)).rejects.toThrow("microphone_unavailable");
      expect(initialTrack.stop).not.toHaveBeenCalled();
      expect(initialTrack.onended).toBeTypeOf("function");
      expect(context.createMediaStreamSource).toHaveBeenCalledOnce();
    } finally { input.close(); }
  });

  it("requests 480-sample renderSizeHint only when enhanced suppression starts enabled", () => {
    const calls: unknown[] = [];
    class RecordingAudioContext {
      constructor(options?: Record<string, unknown>) { calls.push(options); }
    }
    vi.stubGlobal("AudioContext", RecordingAudioContext);

    createVoiceAudioContext(false);
    createVoiceAudioContext(true);
    expect(calls).toEqual([
      { sampleRate: VOICE_INPUT_SAMPLE_RATE },
      { sampleRate: VOICE_INPUT_SAMPLE_RATE, renderSizeHint: RNNOISE_FRAME_SIZE },
    ]);
  });

  it("hot-toggles enhanced suppression on an existing context, caches WASM after recovery, and keeps the outgoing track", async () => {
    const wasmBytes = readFileSync(WASM_PATH);
    const { input, captured, outTrack, gain, context, addModule } = makeMicrophone(128);

    // 1. Failed WASM fetch leaves the microphone running without committing a suppressor and clears cache for retry.
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(input.configure(captured, true)).rejects.toThrow("voice_noise_processing_failed");
    expect(MockWorkletNode.nodes).toHaveLength(0);
    expect(input.stream.getAudioTracks()[0]).toBe(outTrack);

    // 2. Successful hot toggle ON compiles WASM once and connects source -> suppressor -> gain without replacing output track.
    fetchMock.mockImplementation(async () => new Response(wasmBytes, { status: 200, headers: { "content-type": "application/wasm" } }));
    const enabling = input.configure(captured, true);
    await vi.waitFor(() => expect(MockWorkletNode.nodes[0]?.port.onmessage).toBeTypeOf("function"));
    const firstNode = MockWorkletNode.nodes[0]!;
    expect(firstNode.name).toBe(RNNOISE_PROCESSOR);
    expect((firstNode.options.processorOptions as { wasmModule?: unknown }).wasmModule).toBeInstanceOf(WebAssembly.Module);
    firstNode.port.onmessage!({ data: "ready" });
    await enabling;
    expect(firstNode.connect).toHaveBeenCalledWith(gain);
    expect(input.stream.getAudioTracks()[0]).toBe(outTrack);
    expect(context.close).not.toHaveBeenCalled();

    // 3. Hot toggle OFF retires the suppressor cleanly and restores direct source -> gain while keeping output track.
    await input.configure(captured, false);
    expect(firstNode.port.postMessage).toHaveBeenLastCalledWith("close");
    expect(firstNode.port.close).toHaveBeenCalledOnce();
    expect(input.stream.getAudioTracks()[0]).toBe(outTrack);

    // 4. Hot toggle back ON reuses the cached WebAssembly.Module without re-fetching WASM.
    const fetchCountBeforeReuse = fetchMock.mock.calls.length;
    const reEnabling = input.configure(captured, true);
    await vi.waitFor(() => expect(MockWorkletNode.nodes[1]?.port.onmessage).toBeTypeOf("function"));
    const secondNode = MockWorkletNode.nodes[1]!;
    secondNode.port.onmessage!({ data: "ready" });
    await reEnabling;
    expect(fetchMock.mock.calls.length).toBe(fetchCountBeforeReuse);
    expect(addModule).toHaveBeenCalledTimes(3);
    expect(input.stream.getAudioTracks()[0]).toBe(outTrack);

    input.close();
    expect(secondNode.port.postMessage).toHaveBeenLastCalledWith("close");
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("aborts cleanly if the microphone closes while WASM loading is still pending", async () => {
    const { input, captured, context } = makeMicrophone(480);
    let resolveAdd!: () => void;
    context.audioWorklet.addModule = vi.fn(() => new Promise<void>(resolve => { resolveAdd = resolve; }));
    const pending = input.configure(captured, true);
    await vi.waitFor(() => expect(context.audioWorklet.addModule).toHaveBeenCalledOnce());
    input.close();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    resolveAdd();
    expect(MockWorkletNode.nodes).toHaveLength(0);
  });

  it("aborts a stalled WASM fetch on close, starts a fresh fetch on reopen, and ignores the late first response", async () => {
    vi.resetModules();
    const { MicrophoneInput: FreshMicrophoneInput } = await import("../src/client/media/microphone-input");
    const wasmBytes = readFileSync(WASM_PATH);

    const makeFresh = () => {
      const makeNode = () => ({ channelCount: 1, channelCountMode: "max", connect: vi.fn(), disconnect: vi.fn() });
      const inTrack = { id: "in", kind: "audio", readyState: "live", enabled: true, contentHint: "", onended: null, stop: vi.fn() };
      const outTrack = { id: "out", kind: "audio", readyState: "live", enabled: true, contentHint: "", onended: null, stop: vi.fn() };
      const captured = { getAudioTracks: () => [inTrack], getTracks: () => [inTrack] } as unknown as MediaStream;
      const outStream = { getAudioTracks: () => [outTrack], getTracks: () => [outTrack] } as unknown as MediaStream;
      const gain = { ...makeNode(), gain: { value: 1, setTargetAtTime: vi.fn() } };
      const destination = { ...makeNode(), stream: outStream };
      const analyser = { ...makeNode(), fftSize: 0, getFloatTimeDomainData: (s: Float32Array) => s.fill(0) };
      const context = {
        state: "running", sampleRate: VOICE_INPUT_SAMPLE_RATE, baseLatency: 0.01, renderQuantumSize: 480, currentTime: 0,
        audioWorklet: { addModule: vi.fn(async () => {}) },
        createGain: () => gain, createAnalyser: () => analyser,
        createMediaStreamSource: vi.fn(makeNode),
        createMediaStreamDestination: () => destination,
        close: vi.fn(async () => {}),
      };
      return { input: new FreshMicrophoneInput(captured, context as unknown as AudioContext, 1, () => undefined, vi.fn()), captured, outTrack };
    };

    MockWorkletNode.nodes = [];
    vi.stubGlobal("AudioWorkletNode", MockWorkletNode);
    vi.stubGlobal("AudioContext", Object.assign(function FakeCtx() {}, { prototype: { audioWorklet: {} } }));

    let resolveStalledFetch!: (res: Response) => void;
    const signals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      signals.push(init?.signal ?? undefined);
      if (signals.length === 1) {
        return new Promise<Response>(resolve => { resolveStalledFetch = resolve; });
      }
      return Promise.resolve(new Response(wasmBytes, { status: 200, headers: { "content-type": "application/wasm" } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. First open starts fetch #1 and hangs; closing the mic aborts its signal and rejects with AbortError.
    const first = makeFresh();
    const firstPending = first.input.configure(first.captured, true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(signals[0]?.aborted).toBe(false);
    first.input.close();
    expect(signals[0]?.aborted).toBe(true);
    await expect(firstPending).rejects.toMatchObject({ name: "AbortError" });
    expect(MockWorkletNode.nodes).toHaveLength(0);

    // 2. Immediate reopen must start a fresh fetch #2 (not wait on the stalled fetch #1) and succeed.
    const second = makeFresh();
    const secondPending = second.input.configure(second.captured, true);
    await vi.waitFor(() => expect(MockWorkletNode.nodes[0]?.port.onmessage).toBeTypeOf("function"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);
    MockWorkletNode.nodes[0]!.port.onmessage!({ data: "ready" });
    await secondPending;

    // 3. Stale first response arrives late (e.g. 503): must not throw or poison the cached compiled module.
    resolveStalledFetch(new Response(null, { status: 503 }));
    await new Promise(r => setTimeout(r, 0));

    await second.input.configure(second.captured, false);
    const thirdPending = second.input.configure(second.captured, true);
    await vi.waitFor(() => expect(MockWorkletNode.nodes[1]?.port.onmessage).toBeTypeOf("function"));
    MockWorkletNode.nodes[1]!.port.onmessage!({ data: "ready" });
    await thirdPending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second.input.stream.getAudioTracks()[0]).toBe(second.outTrack);
    second.input.close();
  });
});
