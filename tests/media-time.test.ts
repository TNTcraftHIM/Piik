import { expect, test } from "vitest";
import { formatMediaTime } from "../src/client/media/media-time";

test("media labels preserve real elapsed time and distinguish unknown duration", () => {
  expect([0, 64.9, 3675, Number.NaN, Number.POSITIVE_INFINITY].map(formatMediaTime))
    .toEqual(["0:00", "1:04", "1:01:15", "–:––", "–:––"]);
});

test("MP4 and MediaSource report the same clock across second, minute and hour boundaries", () => {
  for (const seconds of [3, 26, 60, 3600]) {
    expect(formatMediaTime(seconds - 0.000001)).toBe(formatMediaTime(seconds));
    expect(formatMediaTime(seconds - 0.001)).toBe(formatMediaTime(seconds - 1));
  }
  expect(formatMediaTime(-0.25)).toBe("0:00");
});
