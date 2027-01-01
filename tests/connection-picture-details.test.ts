import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ConnectionDetails, type ConnectionDetail } from "../src/client/components/living/ConnectionDetails";
import { EMPTY_METRICS } from "../src/client/types";

const direct: ConnectionDetail = {
  key: "direct", connectionId: "direct", label: "To Ada", media: "video", direction: "send", route: "p2p",
  metrics: { ...EMPTY_METRICS, resolution: "1920x1080", framesPerSecond: 60, bitrateKbps: 4200,
    packetLossPercent: 1, rttMs: 12, availableOutgoingKbps: 8000, codec: "video/VP8" },
};
const relay: ConnectionDetail = {
  ...direct, key: "relay", connectionId: "relay", label: "To Lin", route: "sfu",
  metrics: { ...direct.metrics, resolution: "1280x720", framesPerSecond: 30, bitrateKbps: 1400, rttMs: 54 },
};
const render = (rows: ConnectionDetail[], nested?: boolean) =>
  renderToStaticMarkup(createElement(ConnectionDetails, { rows, nested }));

test("an outer picture summary leaves bitrate, loss and network details immediately visible", () => {
  const html = render([direct], true);
  expect(html).not.toMatch(/lr-metrics-more|data-metric="stats\.(resolution|frameRate)/);
  for (const value of ["4200 kbps", "1.0%", "12 ms", "8000 kbps", "VP8", "P2P"]) expect(html).toContain(value);
  // One link is not a total or an average.
  expect(html).toContain('data-metric="stats.bitrate"');
  expect(html).toContain('data-metric="stats.loss"');
});

test("an outer range leaves both named paths and their distinct readings visible", () => {
  const html = render([direct, relay], true);
  expect(html).not.toMatch(/lr-metrics-more|data-metric="stats\.(resolutionRange|frameRateRange)"/);
  for (const value of ["5600 kbps", "To Ada", "1920 × 1080", "60.0 fps", "12 ms", "To Lin", "1280 × 720", "30.0 fps", "54 ms"])
    expect(html).toContain(value);
  expect(html).toContain('data-metric="stats.totalVideoBitrate"');
  expect(html).toContain('data-metric="stats.avgLoss"');
});

test("nested voice and local display metrics do not require a second disclosure", () => {
  const voice = render([{ ...direct, media: "audio", metrics: { ...direct.metrics, audioCodec: "audio/opus" } }], true);
  expect(voice).not.toContain("lr-metrics-more");
  expect(voice).toContain("OPUS");
  const display = render([{ ...direct, detailOnly: true, localDisplay: true }], true);
  expect(display).not.toContain("lr-metrics-more");
  expect(display).toContain("1920 × 1080");
});

test("standalone connection details keep their picture summary and disclosure", () => {
  const html = render([direct, relay]);
  expect(html).toContain('data-metric="stats.resolutionRange"');
  expect(html).toContain('data-metric="stats.frameRateRange"');
  expect(html).toContain("lr-metrics-more");
  expect(html).not.toContain("To Ada");
});
