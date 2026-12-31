import { anySignal } from "../lib/abort-signal";
import { RANGE_BYTES, READ_WINDOW } from "../../shared/core-limits";
import type { WatchByteReader } from "./watch-resource";

/** One window of adjacent reads, shared with the caller's player-wide read limiter. */
export async function* readWatchWindows(read: WatchByteReader<number>, resourceId: string,
  range: { start: number; end: number; size: number }, signal: AbortSignal,
  received?: (length: number) => void): AsyncGenerator<{ offset: number; bytes: Uint8Array }> {
  const controller = new AbortController();
  const reading = anySignal([signal, controller.signal]);
  const windows: Promise<{ offset: number; bytes: Uint8Array }>[] = [];
  let position = range.start;
  const fill = () => {
    while (!reading.aborted && windows.length < READ_WINDOW && position < range.end) {
      const offset = position, length = Math.min(RANGE_BYTES, range.end - offset);
      const pending = read(resourceId, offset, length, reading).then(result => {
        reading.throwIfAborted();
        if (result.totalSize !== range.size || result.bytes.byteLength !== length) throw new Error("watch_media_truncated");
        received?.(length);
        return { offset, bytes: result.bytes };
      });
      // Prefetched failures are consumed in byte order, even when replies arrive out of order.
      void pending.catch(() => {});
      windows.push(pending); position += length;
    }
  };
  try {
    fill();
    while (windows.length) {
      const window = await windows.shift()!;
      reading.throwIfAborted(); fill();
      yield window;
    }
  } finally { controller.abort(); }
}

/**
 * A whole resource, or the range asked of it, held in memory within a budget. A range outside the resource is refused.
 * `received` hears each window's length as it arrives, with the length of the whole answer.
 */
export async function readWatchRange(read: WatchByteReader<number>, resourceId: string,
  { start, end: requestedEnd }: { start: number; end?: number }, budget: number, signal: AbortSignal,
  received: (length: number, total: number) => void): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string }> {
  const requested = (requestedEnd ?? Infinity) - start;
  if (requestedEnd !== undefined && requested > budget) throw new Error("watch_resource_limit");
  const first = await read(resourceId, start, Math.min(RANGE_BYTES, requested), signal);
  signal.throwIfAborted();
  const size = first.totalSize;
  if (size === null || !Number.isSafeInteger(size) || size < 0) throw new Error("watch_media_size_unavailable");
  const end = requestedEnd ?? size;
  if (end > size || start > 0 && start >= end) throw new Error("watch_media_truncated");
  if (end - start > budget) throw new Error("watch_resource_limit");
  const bytes = new Uint8Array(end - start);
  const take = (length: number) => received(length, bytes.length);
  if (first.bytes.length !== Math.min(RANGE_BYTES, bytes.length)) throw new Error("watch_media_truncated");
  bytes.set(first.bytes); take(first.bytes.length);
  for await (const window of readWatchWindows(read, resourceId, { start: start + first.bytes.length, end, size }, signal, take))
    bytes.set(window.bytes, window.offset - start);
  return { bytes, mimeType: first.mimeType };
}
