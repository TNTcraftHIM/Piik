import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { observeDecodedFrameProof } from "../src/client/media/decoded-frame-proof";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    setTimeout,
    clearTimeout,
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("decoded frame proof observer", () => {
  it("accepts the first cumulative frame on a fresh exact transport", async () => {
    const readFramesDecoded = vi
      .fn<() => Promise<Array<{ id: string; framesDecoded: number }>>>()
      .mockResolvedValueOnce([{ id: "video", framesDecoded: 0 }])
      .mockResolvedValueOnce([{ id: "video", framesDecoded: 1 }]);
    const onProof = vi.fn(() => true);

    observeDecodedFrameProof({
      readFramesDecoded,
      owns: () => true,
      onProof,
    });
    await vi.advanceTimersByTimeAsync(100);

    expect(readFramesDecoded).toHaveBeenCalledTimes(2);
    expect(onProof).toHaveBeenCalledOnce();
  });

  it("requires growth beyond a post-resume baseline", async () => {
    const values = [7, 7, 8];
    const onProof = vi.fn(() => true);

    observeDecodedFrameProof({
      readFramesDecoded: async () => [{ id: "video", framesDecoded: values.shift() ?? 8 }],
      owns: () => true,
      requireProgress: true,
      onProof,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(onProof).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(onProof).toHaveBeenCalledOnce();
  });

  it("requires progress on an individual inbound stream after resuming", async () => {
    const onProof = vi.fn(() => true);
    let samples = [{ id: "old", framesDecoded: 8 }];
    observeDecodedFrameProof({
      readFramesDecoded: async () => samples,
      owns: () => true,
      requireProgress: true,
      onProof,
    });
    await vi.advanceTimersByTimeAsync(0);
    samples = [{ id: "old", framesDecoded: 8 }, { id: "new", framesDecoded: 30 }];
    await vi.advanceTimersByTimeAsync(100);
    expect(onProof).not.toHaveBeenCalled();
    samples = [{ id: "new", framesDecoded: 31 }];
    await vi.advanceTimersByTimeAsync(100);
    expect(onProof).toHaveBeenCalledOnce();
  });

  it("serializes reads and ignores an in-flight result after ownership ends", async () => {
    const first = deferred<Array<{ id: string; framesDecoded: number }>>();
    let owned = true;
    const readFramesDecoded = vi.fn(() => first.promise);
    const onProof = vi.fn(() => true);
    const stop = observeDecodedFrameProof({
      readFramesDecoded,
      owns: () => owned,
      onProof,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(readFramesDecoded).toHaveBeenCalledOnce();
    owned = false;
    stop();
    first.resolve([{ id: "video", framesDecoded: 3 }]);
    await Promise.resolve();
    await vi.runAllTimersAsync();

    expect(onProof).not.toHaveBeenCalled();
    expect(readFramesDecoded).toHaveBeenCalledOnce();
  });
});
