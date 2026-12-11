import { vi } from "vitest";

const immediate = globalThis.setImmediate;

type WaitUntilOptions = Parameters<typeof vi.waitFor>[1];

/**
 * Resolves as soon as `fn` stops throwing on a clean macrotask boundary
 * (`setImmediate`, after queued microtasks settle) before falling back to
 * `vi.waitFor` with a 1ms poll interval. Avoids Vitest's 50ms default polling
 * sleep (62.5ms on Windows) without advancing fake-timer clocks.
 */
export async function waitUntil<T>(fn: () => T | Promise<T>, options?: WaitUntilOptions): Promise<T> {
  try {
    return await fn();
  } catch {
    // Wait for a macrotask boundary so sibling microtasks settle before retrying.
  }
  for (let i = 0; i < 6; i++) {
    await new Promise<void>(resolve => immediate(resolve));
    try {
      return await fn();
    } catch {
      // Fall through to vi.waitFor when wall-clock or fake-timer waiting is required.
    }
  }
  const normalized = typeof options === "number" ? { timeout: options } : options;
  return vi.waitFor(fn, vi.isFakeTimers() ? normalized : { interval: 1, ...normalized });
}
