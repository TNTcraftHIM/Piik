import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { ConnectionSummaryCells, frameRateReading, MetricCells } from "../src/client/components/living/Metrics";
import { metricDescriptionKey } from "../src/client/components/living/metric-presentation";
import { EMPTY_METRICS } from "../src/client/types";
import { setCopy, t } from "../src/client/ui/copy";

beforeEach(() => setCopy({ lang: "en" }));

describe("observed metric presentation", () => {
  it("names the frame rate once and explains whether it was sent or decoded, across details and summaries", () => {
    const samples = [60, 120].map(framesPerSecond => ({
      connectionId: String(framesPerSecond), metrics: { ...EMPTY_METRICS, framesPerSecond },
    }));
    const label = "Frame rate";
    expect(frameRateReading(key => key, [60], "send").description).toBe("stats.sendFpsHint");
    expect(metricDescriptionKey(frameRateReading(key => key, [60], "receive").label)).toBe("stats.receiveFpsHint");
    for (const direction of ["send", "receive"] as const) {
      const detail = renderToStaticMarkup(createElement(MetricCells, {
        direction, metrics: samples[1]!.metrics,
      }));
      expect(detail).toContain(label);
      expect(detail).toContain("120.0 fps");
      const summary = renderToStaticMarkup(createElement(ConnectionSummaryCells, {
        direction, media: "video", samples,
      }));
      expect(summary).toContain(label + " range");
      expect(summary).toContain("60.0–120.0 fps");
      const missing = renderToStaticMarkup(createElement(MetricCells, {
        direction, metrics: EMPTY_METRICS,
      }));
      expect(missing).toContain(`aria-label="${label} · No data"`);
      expect(missing).not.toMatch(/\d fps/);
    }
  });

  it("reports dropped frames from the current sampling interval, not the connection lifetime", () => {
    const render = (intervalFramesDropped: number | null) => renderToStaticMarkup(createElement(MetricCells, {
      metrics: { ...EMPTY_METRICS, intervalFramesDropped },
      direction: "receive",
    }));
    expect(render(2)).toContain(`${t("en", "stats.dropped")} · 2"`);
    expect(render(0)).toContain(`${t("en", "stats.dropped")} · 0"`);
    expect(render(null)).not.toContain(t("en", "stats.dropped"));
    expect(render(2)).not.toContain(`${t("en", "stats.dropped")} · 300`);
  });

  it("keeps an unrecognized sender reason distinct from no limitation", () => {
    const render = (qualityLimitationReason: string) => renderToStaticMarkup(createElement(MetricCells, {
      metrics: { ...EMPTY_METRICS, qualityLimitationReason },
      direction: "send",
    }));
    expect(render("none")).toContain(t("en", "stats.quality.normal"));
    expect(render("future-limit")).toContain(t("en", "stats.quality.unclassified"));
    expect(render("future-limit")).not.toContain(t("en", "stats.quality.normal"));
  });

});
