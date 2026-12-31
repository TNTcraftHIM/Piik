import { expect, it, vi } from "vitest";
import { EMPTY_METRICS } from "../src/client/types";
import { browserSampleAgeMs } from "../src/client/channel/native-connection-metrics";

it("ages browser RTP reports against the page time origin without inventing missing timestamps", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(12_000);
  try {
    const metrics = { ...EMPTY_METRICS, sampleTimestampMs: performance.timeOrigin + 3_000 };
    expect(browserSampleAgeMs({ metrics })).toBe(9_000);
    expect(browserSampleAgeMs({ metrics: EMPTY_METRICS })).toBeUndefined();
    expect(browserSampleAgeMs({ metrics, sampleAgeMs: 25 })).toBe(25);
  } finally { now.mockRestore(); }
});
