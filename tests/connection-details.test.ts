import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionDetails } from "../src/client/components/living/ConnectionDetails";
import { reading } from "../src/client/components/living/Metrics";
import { EMPTY_METRICS } from "../src/client/types";
import { summarizeConnectionMetrics } from "../src/client/components/connection-details.ts";

describe("progressive connection details", () => {
  it("writes a measured zero as zero and a missing reading as missing", () => {
    const write = (value: number | null) => reading(key => key, value, "%", 1);
    expect(write(1.25)).toBe("1.3%");
    expect(write(0)).toBe("0.0%");
    expect(write(null)).toBe("connection.noSample");
    expect(write(Number.NaN)).toBe("connection.noSample");
  });

  it("weights received packet loss by packets and counts a shared transport RTT once", () => {
    const samples = [
      { connectionId: "relay", metrics: { ...EMPTY_METRICS, bitrateKbps: 80, rttMs: 20, intervalPacketsReceived: 90, intervalPacketsLost: 10 } },
      { connectionId: "relay", metrics: { ...EMPTY_METRICS, bitrateKbps: 60, rttMs: 20, intervalPacketsReceived: 990, intervalPacketsLost: 10 } },
      { connectionId: "direct", metrics: { ...EMPTY_METRICS, bitrateKbps: 70, rttMs: 60, intervalPacketsReceived: 0, intervalPacketsLost: 0 } },
    ];
    expect(summarizeConnectionMetrics(samples, "receive")).toMatchObject({ bitrateKbps: 210, rttMs: 40, packetLossPercent: 100 * 20 / 1100 });
  });

  it("averages measured RTTs within each connection before giving connections equal weight", () => {
    const sample = (connectionId: string, rttMs: number | null) => ({ connectionId, metrics: { ...EMPTY_METRICS, rttMs } });
    const unknown = sample("unknown", null);
    const rows = [sample("relay", 20), sample("relay", null), sample("relay", 230), sample("direct", 0), unknown];
    expect(summarizeConnectionMetrics(rows, "send").rttMs).toBe(62.5);
    expect(summarizeConnectionMetrics([...rows].reverse(), "send").rttMs).toBe(62.5);
    expect(summarizeConnectionMetrics([unknown], "receive").rttMs).toBeNull();
  });

  it("requires a bitrate from every stream before reporting the total", () => {
    const paused = { connectionId: "same-peer", metrics: { ...EMPTY_METRICS, bitrateKbps: 0 } };
    const active = { connectionId: "same-peer", metrics: { ...EMPTY_METRICS, bitrateKbps: 80 } };
    const unmeasured = { connectionId: "same-peer", metrics: EMPTY_METRICS };
    expect(summarizeConnectionMetrics([active, unmeasured], "send").bitrateKbps).toBeNull();
    expect(summarizeConnectionMetrics([active, paused], "send").bitrateKbps).toBe(80);
    expect(summarizeConnectionMetrics([paused], "send").bitrateKbps).toBe(0);
  });

  it("keeps many physical connections within four media and direction summaries", () => {
    const rows = (["video", "audio"] as const).flatMap(media => (["receive", "send"] as const).flatMap(direction =>
      [1, 2, 3].map(index => ({ key: `${media}/${direction}/${index}`, connectionId: String(index), media, direction, label: `Peer ${index}`,
        metrics: { ...EMPTY_METRICS, bitrateKbps: 64 } }))));
    const html = renderToStaticMarkup(createElement(ConnectionDetails, { rows }));
    expect(html.match(/class="lr-media-detail lr-connection-summary"/g)).toHaveLength(4);
    expect(renderToStaticMarkup(createElement(ConnectionDetails, { rows: [] }))).toBe("");
  });

  it("keeps mixed receive loss unknown when a Native report has no window counts", () => {
    const browser = { connectionId: "browser", metrics: { ...EMPTY_METRICS,
      packetLossPercent: 0, intervalPacketsReceived: 100, intervalPacketsLost: 0 } };
    const native = { connectionId: "native", metrics: { ...EMPTY_METRICS, packetLossPercent: 50 } };
    expect(summarizeConnectionMetrics([browser, native], "receive").packetLossPercent).toBeNull();
    expect(summarizeConnectionMetrics([native], "receive").packetLossPercent).toBe(50);
    expect(summarizeConnectionMetrics([browser, native], "send").packetLossPercent).toBe(25);
  });
});
