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
  const output = new BrowserEncodingOutput({ createEncodedStreams: () => ({
    readable: carrier.readable, writable: new WritableStream({ write }),
  }) } as unknown as RTCRtpSender, failure, {});
  outputs.push(output);
  const writer = carrier.writable.getWriter();
  return { output, write, failure, receive: async (value: RTCEncodedVideoFrame) => {
    await writer.write(value);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } };
}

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
  output.select("candidate", async () => undefined, () => undefined, () => accepted, () => undefined);
  output.push("candidate", frame(960, 540));
  output.push("current", frame(1280, 720, "delta"));
  await receive(frame(16, 16));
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

it("finishes an accepted selection after pause without rejecting its ownership again", async () => {
  const { output, write, receive, failure } = liveOutput();
  const requestKey = vi.fn(async () => undefined), selected = vi.fn();
  const accept = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  let complete!: () => void;
  write.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  output.select("candidate", requestKey, selected, accept, () => undefined);
  output.push("candidate", frame(1280, 720));
  await receive(frame(16, 16));
  output.setPaused(true);
  complete();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(selected).not.toHaveBeenCalled();
  output.setPaused(false);
  output.push("candidate", frame(1280, 720));
  await receive(frame(16, 16));
  expect(accept).toHaveBeenCalledOnce();
  expect(selected).toHaveBeenCalledOnce();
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

it("absorbs only the single 16x16 resize keyframe on ordinary-to-carrier adoption while keeping real PLIs active", async () => {
  const { output, write, receive, failure } = liveOutput();
  const requestKey = vi.fn(async () => undefined), selected = vi.fn();
  output.passthrough(vi.fn(async () => undefined));
  await receive(frame(1904, 1048, "key"));
  output.select("shared", requestKey, selected, () => true, () => undefined);
  output.push("shared", frame(1904, 1048, "key"));
  await receive(frame(1904, 1048, "delta"));
  expect(selected).toHaveBeenCalledOnce();
  expect(requestKey).toHaveBeenCalledOnce();
  requestKey.mockClear();
  write.mockClear();

  // Track swap armed: a pre-swap full-size keyframe is a real PLI and MUST trigger recovery without disarming the resize wait.
  output.beginCarrierSwitch();
  output.push("shared", frame(1904, 1048, "delta"));
  await receive(frame(1904, 1048, "key"));
  expect(requestKey).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();

  // Producer recovers onto the pending carrier clock; a dimensionless (unknown width) keyframe also keeps normal
  // recovery active and MUST NOT disarm the 16x16 resize-key latch.
  requestKey.mockClear();
  output.push("shared", frame(1904, 1048, "key"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(write).toHaveBeenCalledOnce();
  output.push("shared", frame(1904, 1048, "delta"));
  await receive(frame(undefined, undefined, "key"));
  expect(requestKey).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();

  // Producer recovers again; the subsequent known 16x16 carrier resize keyframe IS absorbed without invoking requestKey.
  requestKey.mockClear();
  output.push("shared", frame(1904, 1048, "key"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(write).toHaveBeenCalledTimes(2);
  output.push("shared", frame(1904, 1048, "delta"));
  await receive(frame(16, 16, "key"));
  expect(requestKey).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(3);
  expect(write.mock.lastCall?.[0].type).toBe("delta");

  // A subsequent 16x16 keyframe on the carrier track is a real remote PLI and MUST invoke requestKey immediately.
  output.push("shared", frame(1904, 1048, "delta"));
  await receive(frame(16, 16, "key"));
  expect(requestKey).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledTimes(3);

  // Cancelling a rolled-back carrier switch also leaves real 16x16 PLIs active.
  requestKey.mockClear();
  output.push("shared", frame(1904, 1048, "key"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  output.beginCarrierSwitch();
  output.cancelCarrierSwitch();
  output.push("shared", frame(1904, 1048, "delta"));
  await receive(frame(16, 16, "key"));
  expect(requestKey).toHaveBeenCalledOnce();
  expect(failure).not.toHaveBeenCalled();
});
