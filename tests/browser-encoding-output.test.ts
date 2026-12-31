import { afterEach, expect, it, vi } from "vitest";
import { BrowserEncodingOutput } from "../src/client/media/browser-encoding-output";

const outputs: BrowserEncodingOutput[] = [];
afterEach(() => {
  for (const output of outputs.splice(0)) output.dispose();
  vi.unstubAllGlobals();
});

function frame(width: number | undefined, height: number | undefined, type: RTCEncodedVideoFrame["type"] = "key", payloadType = 96): RTCEncodedVideoFrame {
  return { type, timestamp: 123, data: new ArrayBuffer(1), getMetadata: () => ({ width, height, payloadType }) } as RTCEncodedVideoFrame;
}

function liveOutput() {
  vi.stubGlobal("document", { createElement: () => ({
    getContext: () => ({ fillRect: () => undefined }),
    captureStream: () => ({ getVideoTracks: () => [{ stop: vi.fn(), requestFrame: vi.fn() }] }),
  }) });
  vi.stubGlobal("RTCEncodedVideoFrame", class {
    readonly data: ArrayBuffer;
    readonly type: RTCEncodedVideoFrame["type"];
    readonly timestamp: number;
    constructor(private readonly frame: RTCEncodedVideoFrame, options?: { metadata: { rtpTimestamp: number } }) {
      this.data = frame.data.slice(0); this.type = frame.type;
      this.timestamp = options?.metadata.rtpTimestamp ?? frame.timestamp;
    }
    getMetadata() { return this.frame.getMetadata(); }
  });
  const carrier = new TransformStream<RTCEncodedVideoFrame>();
  const write = vi.fn<(_frame: RTCEncodedVideoFrame) => void | Promise<void>>(() => undefined), failure = vi.fn();
  let stream!: WritableStreamDefaultController;
  const output = new BrowserEncodingOutput({ createEncodedStreams: () => ({
    readable: carrier.readable, writable: new WritableStream({ start: controller => { stream = controller; }, write }),
  }) } as unknown as RTCRtpSender, failure, {});
  outputs.push(output);
  const writer = carrier.writable.getWriter();
  return { output, write, failure, stream, receive: async (value: RTCEncodedVideoFrame) => {
    await writer.write(value);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } };
}

it("leaves the sender's stream no error that would keep the retired output", () => {
  const { output, stream } = liveOutput();
  output.dispose();
  expect(stream.signal.aborted).toBe(true);
  expect(stream.signal.reason).not.toBeInstanceOf(Error);
});

it.each(["candidate", "current"] as const)("returns an incompatible %s to ordinary sending on the same writer", async (state) => {
  const { output, write, receive, failure } = liveOutput();
  const selected = vi.fn(), requestKey = vi.fn(async () => undefined);
  const ordinary = vi.fn(() => output.passthrough(requestKey));
  output.select("producer", requestKey, selected, () => true, ordinary);
  if (state === "current") {
    output.push("producer", frame(1280, 720));
    await receive(frame(16, 16));
    expect(selected).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    selected.mockClear();
    write.mockClear();
  }
  const type = state === "current" ? "delta" : "key";
  output.push("producer", frame(1280, 720, type, 96));
  await receive(frame(16, 16, type, 124));
  expect(ordinary).toHaveBeenCalledOnce();
  expect(selected).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  const own = frame(1280, 720, "key", 124);
  await receive(own);
  expect(write.mock.lastCall?.[0]).toBe(own);
  expect(failure).not.toHaveBeenCalled();
});

it("rejects a regressed recovery frame before writing or replacing the healthy output", async () => {
  const { output, write, receive, failure } = liveOutput();
  const requestKey = vi.fn(async () => undefined), selected = vi.fn();
  output.select("current", requestKey, () => undefined, () => true, () => undefined);
  output.push("current", frame(1280, 720));
  await receive(frame(16, 16));

  const accept = vi.fn((metadata: RTCEncodedVideoFrameMetadata) => metadata.height! >= 720);
  output.select("candidate", requestKey, selected, accept, () => undefined);
  output.push("candidate", frame(960, 540));
  output.push("current", frame(1280, 720, "delta"));
  await receive(frame(16, 16, "delta"));
  expect(accept).toHaveBeenCalledWith({ width: 960, height: 540, payloadType: 96 });
  expect(selected).not.toHaveBeenCalled();
  expect(write.mock.calls.map(([value]) => value.getMetadata().height)).toEqual([720, 720]);
  expect(output.snapshot().lastProducerId).toBe("current");

  // A rejected pending producer cannot revive itself on its next key.
  output.push("candidate", frame(1920, 1080));
  output.push("current", frame(1280, 720, "delta"));
  await receive(frame(16, 16, "delta"));
  expect(accept).toHaveBeenCalledOnce();
  expect(write.mock.calls.map(([value]) => value.getMetadata().height)).toEqual([720, 720, 720]);
  expect(failure).not.toHaveBeenCalled();
});

it.each([false, true])("keeps an in-flight ordinary key when selection starts (cancel=%s)", async (cancel) => {
  const { output, write, receive, failure } = liveOutput();
  let complete!: () => void;
  write.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  output.passthrough(async () => undefined);
  await receive(frame(1920, 1080));
  output.select("warm", async () => undefined, vi.fn(), () => true, vi.fn());
  if (cancel) expect(output.cancelSelection("warm")).toBe(true);
  complete();
  await receive(frame(1920, 1080, "delta"));
  expect(write.mock.calls.map(([value]) => value.type)).toEqual(["key", "delta"]);
  expect(failure).not.toHaveBeenCalled();
});

it.each([false, true])("only fails a rejected ordinary request while still waiting for its key (writing=%s)", async (writing) => {
  const { output, write, receive, failure } = liveOutput();
  let reject!: (error: Error) => void, complete!: () => void;
  write.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  output.passthrough(() => new Promise<void>((_, fail) => { reject = fail; }));
  if (writing) await receive(frame(1920, 1080));
  output.select("warm", async () => undefined, vi.fn(), () => true, vi.fn());
  reject(new Error("key request failed"));
  await Promise.resolve();
  if (!writing) {
    expect(failure).toHaveBeenCalledOnce();
    return;
  }
  complete();
  await receive(frame(1920, 1080, "delta"));
  expect(write).toHaveBeenCalledTimes(2);
  expect(failure).not.toHaveBeenCalled();
});

it("waits for a fresh clock when selecting after an idle carrier", async () => {
  const { output, write, receive } = liveOutput();
  await receive(frame(16, 16, "delta"));
  output.select("warm", async () => undefined, vi.fn(), () => true, vi.fn());
  output.push("warm", frame(1920, 1080));
  await receive({ ...frame(16, 16, "delta"), timestamp: 456 });
  expect(write.mock.calls.map(([value]) => value.timestamp)).toEqual([456]);
});

it("keeps writing ordinary frames until the warm selection supplies a usable key", async () => {
  const { output, write, receive } = liveOutput();
  const requestKey = vi.fn(async () => undefined), committed = vi.fn();
  output.passthrough(async () => undefined);
  await receive(frame(1920, 1080));
  output.select("warm", requestKey, committed, metadata => metadata.width === 1920 ? true : "wait", vi.fn());
  output.push("warm", frame(undefined, undefined));
  output.push("warm", frame(1920, 1080, "delta"));
  const ordinary = frame(1920, 1080, "delta");
  await receive(ordinary);
  output.push("warm", frame(1920, 1080, "delta"));
  await receive(ordinary);
  expect(write.mock.calls.slice(1).map(([value]) => value)).toEqual([ordinary, ordinary]);
  expect(committed).not.toHaveBeenCalled();
  output.push("warm", frame(1920, 1080));
  await receive(ordinary);
  expect(output.snapshot().lastProducerId).toBe("warm");
  expect(committed).toHaveBeenCalledOnce();
  expect(requestKey).toHaveBeenCalledOnce();
});

it.each([
  [false, "key"], [false, "delta"], [true, "key"], [true, "delta"],
] as const)("preserves an ordinary stream across a payload mismatch (started=%s, frame=%s)", async (started, type) => {
  const { output, write, receive, failure } = liveOutput();
  const ordinary = (kind: RTCEncodedVideoFrame["type"]) => frame(1280, 720, kind, 124);
  const incompatible = vi.fn(), selected = vi.fn();
  output.passthrough(async () => undefined);
  if (started) await receive(ordinary("key"));
  write.mockClear();
  output.select("candidate", async () => undefined, selected, () => true, incompatible);
  output.push("candidate", frame(1280, 720, "key", 96));
  const own = ordinary(type), next = ordinary("delta");
  await receive(own);
  await receive(next);
  expect(incompatible).toHaveBeenCalledOnce();
  expect(selected).not.toHaveBeenCalled();
  expect(write.mock.calls.map(([value]) => value)).toEqual(started || type === "key" ? [own, next] : []);
  expect(failure).not.toHaveBeenCalled();
});

it.each([false, true])("preserves the ordinary stream's recovery boundary after rejection (started=%s)", async (started) => {
  const { output, write, receive, failure } = liveOutput();
  const requestKey = vi.fn(async () => undefined), selected = vi.fn();
  output.passthrough(requestKey);
  if (started) await receive(frame(1280, 720));
  output.select("candidate", requestKey, selected, () => false, () => undefined);
  output.push("candidate", frame(960, 540));
  const delta = frame(1280, 720, "delta");
  await receive(delta);
  expect(write.mock.calls.map(([value]) => value.type)).toEqual(started ? ["key", "delta"] : []);
  if (started) expect(write.mock.lastCall?.[0]).toBe(delta);
  await receive(frame(1280, 720));
  expect(output.snapshot().lastProducerId).toBeNull();
  expect(selected).not.toHaveBeenCalled();
  expect(failure).not.toHaveBeenCalled();
});

it("still recovers the current stream when a carrier key cannot use the rejected candidate", async () => {
  const { output, write, receive, failure } = liveOutput();
  const requestCurrentKey = vi.fn(async () => undefined);
  output.select("current", requestCurrentKey, () => undefined, () => true, () => undefined);
  output.push("current", frame(1280, 720));
  await receive(frame(16, 16));
  requestCurrentKey.mockClear();

  output.select("candidate", async () => undefined, () => undefined, () => false, () => undefined);
  output.push("candidate", frame(960, 540));
  output.push("current", frame(1280, 720, "delta"));
  await receive(frame(16, 16));
  expect(requestCurrentKey).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  output.push("current", frame(1280, 720));
  await receive(frame(16, 16, "delta"));
  expect(write.mock.calls.map(([value]) => value.type)).toEqual(["key", "key"]);
  expect(failure).not.toHaveBeenCalled();
});

it.each([false, true])("retains the newest clock and recovery across a pending write (accepted=%s)", async (accepted) => {
  const { output, write, receive, failure } = liveOutput();
  const requestKey = vi.fn(async () => undefined);
  output.select("current", requestKey, () => undefined, () => true, () => undefined);
  output.push("current", frame(1280, 720));
  await receive(frame(16, 16));
  requestKey.mockClear();
  let complete!: () => void;
  write.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  output.push("current", frame(1280, 720, "delta"));
  await receive(frame(16, 16, "delta"));
  await receive(frame(16, 16));
  output.select("candidate", async () => undefined, () => undefined, () => accepted, () => undefined);
  output.push("candidate", frame(960, 540));
  output.push("current", frame(1280, 720, "delta"));
  await receive({ ...frame(16, 16, "delta"), timestamp: 456 });
  complete();
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (accepted) {
    expect(requestKey).not.toHaveBeenCalled();
    expect(output.snapshot().lastProducerId).toBe("candidate");
  } else {
    expect(requestKey).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledTimes(2);
    output.push("current", frame(1280, 720));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(write.mock.lastCall?.[0].timestamp).toBe(456);
  expect(write.mock.lastCall?.[0].type).toBe("key");
  expect(failure).not.toHaveBeenCalled();
});

it.each(["streams", "writer"])("releases its carrier when %s initialization fails", (stage) => {
  const track = { stop: vi.fn(), contentHint: "" };
  vi.stubGlobal("document", { createElement: () => ({
    getContext: () => ({}), captureStream: () => ({ getVideoTracks: () => [track] }),
  }) });
  const failure = new DOMException("Already acquired", "InvalidStateError");
  const sender = { createEncodedStreams: () => {
    if (stage === "streams") throw failure;
    return { writable: { getWriter: () => { throw failure; } } };
  } } as unknown as RTCRtpSender;
  const onFailure = vi.fn();
  expect(() => new BrowserEncodingOutput(sender, onFailure, {})).toThrow(failure);
  expect(track.stop).toHaveBeenCalledOnce();
  // Construction has no live owner yet; start()'s caller handles its rejection.
  expect(onFailure).not.toHaveBeenCalled();
});

it.each([false, true])("a key written across pause still owns the selection on resume (mismatch=%s)", async mismatch => {
  const { output, write, receive, failure } = liveOutput();
  const requestKey = vi.fn(async () => undefined), selected = vi.fn();
  const accept = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  let complete!: () => void;
  write.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  let cancelled: boolean | undefined;
  output.select("candidate", requestKey, selected, accept, () => {
    cancelled = output.cancelSelection("candidate");
  });
  output.push("candidate", frame(1280, 720));
  await receive(frame(16, 16));
  output.setPaused(true);
  complete();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(selected).not.toHaveBeenCalled();
  output.setPaused(false);
  output.push("candidate", frame(1280, 720, "key", mismatch ? 124 : 96));
  await receive(frame(16, 16));
  expect(accept).toHaveBeenCalledOnce();
  expect(cancelled).toBe(mismatch ? false : undefined);
  expect(selected).toHaveBeenCalledTimes(mismatch ? 0 : 1);
  expect(output.snapshot().lastProducerId).toBe("candidate");
  expect(failure).not.toHaveBeenCalled();
});

it.each([false, true])("cancels only a selection whose key has not started writing (writing=%s)", async (writing) => {
  const { output, write, receive, failure } = liveOutput();
  const requestKey = vi.fn(async () => undefined), selected = vi.fn();
  output.select("current", requestKey, () => undefined, () => true, () => undefined);
  output.push("current", frame(1280, 720));
  await receive(frame(16, 16));
  output.select("candidate", requestKey, selected, () => true, () => undefined);
  output.push("candidate", frame(1280, 720));
  let complete!: () => void;
  if (writing) {
    write.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
    await receive(frame(16, 16));
  }
  const cancelled = output.cancelSelection("candidate");
  if (writing) complete();
  else {
    output.push("candidate", frame(1280, 720));
    output.push("current", frame(1280, 720, "delta"));
  }
  await receive(frame(16, 16, "delta"));
  expect(cancelled).toBe(!writing);
  expect(selected).toHaveBeenCalledTimes(writing ? 1 : 0);
  expect(output.snapshot().lastProducerId).toBe(writing ? "candidate" : "current");
  expect(failure).not.toHaveBeenCalled();
});

it("coalesced canvas requests do not strand an encoded frame after completion", async () => {
  const { output, write, receive } = liveOutput();
  const selected = vi.fn(), recovery = vi.fn(async () => {});
  output.select("input", recovery, selected, () => true, () => {});
  output.push("input", frame(640, 360));
  await receive(frame(16, 16));
  expect(selected).toHaveBeenCalledOnce();
  const clock = vi.mocked(output.track.requestFrame);
  clock.mockClear(); write.mockClear(); recovery.mockClear();
  output.push("input", frame(640, 360, "delta"));
  output.push("input", frame(640, 360, "delta"));
  expect(clock).toHaveBeenCalledTimes(2);
  // captureStream's requested flag coalesces both calls into one painted frame.
  await receive(frame(16, 16, "delta"));
  expect(write).toHaveBeenCalledOnce();
  expect(recovery).not.toHaveBeenCalled();
  expect(clock).toHaveBeenCalledTimes(3);
  await receive({ ...frame(16, 16, "delta"), timestamp: 456 });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.lastCall![0].timestamp).toBe(456);
});

it.each([[16, 16], [960, 540], [undefined, undefined]] as const)(
  "a %s × %s carrier key consumes a queued key or waits for one", async (width, height) => {
    const { output, write, receive, failure } = liveOutput();
    const requestKey = vi.fn(async () => undefined);
    output.select("shared", requestKey, vi.fn(), () => true, vi.fn());
    output.push("shared", frame(960, 540));
    await receive(frame(960, 540, "delta"));
    requestKey.mockClear();
    write.mockClear();

    output.push("shared", frame(960, 540));
    await receive(frame(width, height));
    expect(requestKey).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledOnce();

    output.push("shared", frame(960, 540, "delta"));
    await receive(frame(width, height));
    await receive({ ...frame(width, height, "delta"), timestamp: 456 });
    expect(requestKey).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    output.push("shared", frame(960, 540));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(write.mock.calls.map(([f]) => [f.type, f.timestamp])).toEqual([["key", 123], ["key", 456]]);
    expect(failure).not.toHaveBeenCalled();
  },
);

it("coalesces recovery until a key arrives without stalling the other viewer", async () => {
  const a = liveOutput(), b = liveOutput();
  const request = vi.fn(async (): Promise<void> => undefined);
  const push = (type: RTCEncodedVideoFrame["type"]) => {
    const picture = frame(1280, 720, type);
    for (const { output } of [a, b]) output.push("shared", picture);
  };
  for (const { output } of [a, b]) output.select("shared", request, vi.fn(), () => true, vi.fn());
  push("key");
  await Promise.all([a.receive(frame(16, 16)), b.receive(frame(16, 16))]);
  request.mockClear();
  vi.mocked(a.output.track.requestFrame).mockClear();

  await a.receive(frame(16, 16));
  expect(request).toHaveBeenCalledOnce();
  await request.mock.results[0]!.value;
  // The producer accepted the request, but so far supplied only dependent frames.
  for (let i = 0; i < 2; i++) {
    push("delta");
    await b.receive(frame(16, 16, "delta"));
  }
  expect(a.output.track.requestFrame).not.toHaveBeenCalled();
  expect(a.write).toHaveBeenCalledOnce();
  expect(b.write).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenCalledOnce();

  await a.receive({ ...frame(16, 16, "key"), timestamp: 456 });
  expect(request).toHaveBeenCalledOnce();
  push("key");
  await b.receive(frame(16, 16, "delta"));
  expect(a.write.mock.lastCall?.[0]).toMatchObject({ type: "key", timestamp: 456 });
  expect(b.write.mock.calls.map(([f]) => f.type)).toEqual(["key", "delta", "delta", "key"]);
  await a.receive({ ...frame(16, 16, "key"), timestamp: 789 });
  expect(request).toHaveBeenCalledTimes(2);
  expect(a.failure).not.toHaveBeenCalled();
  expect(b.failure).not.toHaveBeenCalled();
});
