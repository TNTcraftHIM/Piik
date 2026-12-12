import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { QualityPresets, VideoCodecControl, VideoRateControls } from "../src/client/components/living/QualityPresets";
import { supportsSoftwareCaptureEncoding } from "../src/client/channel/app-link";
import { QUALITY_PROFILES, VIDEO_CAPTURE_LIMITS } from "../src/client/media/quality";

import { mountReactDOM } from "./fixtures/react-dom";

describe("Numeric quality editing group", () => {
  it.each([
    { fps: 30, mbps: 5, maxFps: 240, maxMbps: 240, sliderFps: 60, sliderMbps: 12 },
    { fps: 15, mbps: 5, maxFps: 30, maxMbps: 10, sliderFps: 30, sliderMbps: 10 },
    { fps: 25, mbps: 5, maxFps: 29, maxMbps: 5.2, sliderFps: 25, sliderMbps: 5 },
  ])("keeps common sliders separate from accepted input limits ($maxFps fps, $maxMbps Mbps)", test => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(createElement(VideoRateControls, {
      value: { ...QUALITY_PROFILES["1080p30"], maxFramerate: test.fps, maxBitrate: test.mbps * 1_000_000 },
      limits: { ...VIDEO_CAPTURE_LIMITS, maxVideoFramerate: test.maxFps, maxVideoBitrate: test.maxMbps * 1_000_000 },
      disabled: false, onChange,
    }));
    const inputs = html.match(/<input\b[^>]*>/g)!;
    const numbers = inputs.filter(input => input.includes('type="number"'));
    const sliders = inputs.filter(input => input.includes('type="range"'));
    for (const [index, value, max, sliderMin, sliderMax, step] of [
      [0, test.fps, test.maxFps, 15, test.sliderFps, 5], [1, test.mbps, test.maxMbps, 2, test.sliderMbps, 0.5],
    ] as const) {
      if (index === 1) {
        expect(numbers[index]).toContain('min="0.000001"');
        expect(numbers[index]).toContain('step="0.000001"');
      }
      expect(numbers[index]).toContain(`max="${max}"`);
      expect(numbers[index]).toContain(`value="${value}"`);
      expect(sliders[index]).toContain(`min="${sliderMin}"`);
      expect(sliders[index]).toContain(`max="${sliderMax}"`);
      expect(sliders[index]).toContain(`step="${step}"`);
      expect(sliders[index]).toContain(`value="${value}"`);
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    { fps: 144, mbps: 80, maxFps: 240, maxMbps: 240, returnFps: 60, returnMbps: 12 },
    { fps: 5, mbps: 0.5, maxFps: 240, maxMbps: 240, returnFps: 15, returnMbps: 2 },
    { fps: 29, mbps: 5.1, maxFps: 240, maxMbps: 240, returnFps: 30, returnMbps: 5 },
    { fps: 29, mbps: 5.2, maxFps: 29, maxMbps: 5.2, returnFps: 25, returnMbps: 5 },
    { fps: 8, mbps: 0.5, maxFps: 10, maxMbps: 1, returnFps: null, returnMbps: null },
  ])("preserves custom values without an inaccurate slider ($fps fps, $mbps Mbps)", test => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(createElement(VideoRateControls, {
      value: { ...QUALITY_PROFILES["1080p30"], maxFramerate: test.fps, maxBitrate: test.mbps * 1_000_000 },
      limits: { ...VIDEO_CAPTURE_LIMITS, maxVideoFramerate: test.maxFps, maxVideoBitrate: test.maxMbps * 1_000_000 },
      disabled: false, onChange,
    }));
    const fields = html.split('<div class="lr-quality-rate">').slice(1);
    expect(fields).toHaveLength(2);
    for (const [index, value, nearest, unit] of [[0, test.fps, test.returnFps, "fps"], [1, test.mbps, test.returnMbps, "Mbps"]] as const) {
      expect(fields[index]).toContain(`value="${value}"`);
      expect(fields[index]).not.toContain('type="range"');
      expect(fields[index]).toContain('class="lr-quality-custom"');
      if (nearest === null) expect(fields[index]).not.toContain('class="lr-btn is-dense"');
      else expect(fields[index]).toMatch(new RegExp(`<button[^>]*aria-label="[^"]*${nearest} ${unit}`));
    }
    expect(onChange).not.toHaveBeenCalled();
  });

});

it("keeps compatible codecs primary and groups AV1 and HEVC under expandable More codecs", () => {
  const compatibleOnly = renderToStaticMarkup(createElement(VideoCodecControl, {
    value: "auto", formats: ["h264", "vp8"], onChange: vi.fn(),
  }));
  expect(compatibleOnly).not.toContain("<details");

  const collapsed = renderToStaticMarkup(createElement(VideoCodecControl, {
    value: "auto", formats: ["h264", "av1"], onChange: vi.fn(),
  }));
  const [primaryHtml, moreHtml] = collapsed.split("<details");
  expect([...primaryHtml.matchAll(/<button[^>]* value="([^"]+)"/g)].map(match => match[1])).toEqual(["auto", "h264"]);
  expect(moreHtml).toBeDefined();
  expect(moreHtml).not.toMatch(/^[^>]*\bopen\b/);
  expect([...moreHtml.matchAll(/<button[^>]* value="([^"]+)"/g)].map(match => match[1])).toEqual(["av1"]);

  const selectedAdvanced = renderToStaticMarkup(createElement(VideoCodecControl, {
    value: "h265", formats: ["h264", "vp8", "av1", "h265"], onChange: vi.fn(),
  }));
  expect(selectedAdvanced).toMatch(/<details[^>]*\bopen\b/);
  expect(selectedAdvanced).toContain(">HEVC<");
});

it("keeps a requested codec selected when its capability disappears and returns", async () => {
  const { root, container } = mountReactDOM();
  const onChange = vi.fn();
  const render = (hasHEVC: boolean) => act(() => root.render(createElement(VideoCodecControl, {
    value: "h265", formats: hasHEVC ? ["h264", "h265"] : ["h264"], onChange,
  })));
  const button = (value: string) => Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("value") === value);
  try {
    await render(true);
    const selected = button("h265")!;
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    await render(false);
    expect(button("h265")).toBe(selected);
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(selected.getAttribute("aria-disabled")).toBe("true");
    expect(button("auto")?.hasAttribute("aria-disabled")).toBe(false);
    expect(button("vp8")).toBeUndefined();
    await render(true);
    expect(button("h265")).toBe(selected);
    expect(selected.hasAttribute("aria-disabled")).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it("requires a software floor for Auto and advanced Native encoding", () => {
  expect(supportsSoftwareCaptureEncoding(["av1", "h265"], "auto")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["av1", "h265"], "av1")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["av1", "h265"], "h265")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["h264", "av1"], "auto")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["h264", "av1"], "av1")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["vp8", "h265"], "h265")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["h264"], "h265")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["h264"], "h264")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["h264"], "vp8")).toBe(false);
});

describe("Encoder choices locked by a running share", () => {
  it("announce why the codec cannot change instead of its usual hint", () => {
    const html = renderToStaticMarkup(createElement(VideoCodecControl, { value: "auto", lockedReason: "Fixed while sharing.", onChange: vi.fn() }));
    const chips = html.match(/<button\b[^>]*>/g)!;
    expect(chips).toHaveLength(3);
    for (const chip of chips) {
      expect(chip).toContain('aria-disabled="true"');
      expect(chip).toContain("Fixed while sharing.");
    }
  });
});

it("submits a slider selection and preserves the accepted value until the owner updates it", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onChange = vi.fn();
  const render = (maxFramerate: number) => act(() => root.render(createElement(VideoRateControls, {
    value: { ...QUALITY_PROFILES["1080p30"], maxFramerate },
    limits: VIDEO_CAPTURE_LIMITS, disabled: false, onChange,
  })));
  const slider = () => Array.from(container.getElementsByTagName("input"))
    .find(input => (input as unknown as HTMLInputElement).type === "range")!;
  try {
    await render(30);
    Object.assign(slider(), { valueAsNumber: 45 });
    await act(() => dispatch("click", slider()));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ maxFramerate: 45 });
    expect(slider()).toMatchObject({ value: "30" });
    await render(45);
    expect(slider()).toMatchObject({ value: "45" });
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("selects Auto through the codec button", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onChange = vi.fn();
  try {
    await act(() => root.render(createElement(VideoCodecControl, { value: "h264", onChange })));
    const auto = Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("value") === "auto")!;
    expect(auto.getAttribute("aria-pressed")).toBe("false");
    Object.assign(auto, { blur() {} });
    await act(() => dispatch("click", auto));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("auto");
    await act(() => root.render(createElement(VideoCodecControl, { value: "auto", onChange })));
    expect(auto.getAttribute("aria-pressed")).toBe("true");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("offers only presets within the device's capture capability", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onSelect = vi.fn();
  try {
    await act(() => root.render(createElement(QualityPresets, {
      selected: "1080p30",
      limits: { ...VIDEO_CAPTURE_LIMITS, maxVideoFramerate: 30 },
      onSelect,
    })));
    const presets = Array.from(container.getElementsByTagName("button"));
    const hd = presets.find(button => button.getAttribute("aria-label")?.includes("1080p 30"))!;
    const fast = presets.find(button => button.getAttribute("aria-label")?.includes("1080p 60"))!;
    expect(hd.hasAttribute("disabled")).toBe(false);
    expect(fast.hasAttribute("disabled")).toBe(true);
    await act(() => dispatch("click", fast));
    expect(onSelect).not.toHaveBeenCalled();
    await act(() => dispatch("click", hd));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("1080p30");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("a rate button step that would pass the minimum is not taken", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onChange = vi.fn();
  const render = (maxBitrate: number) => act(() => root.render(createElement(VideoRateControls, {
    value: { ...QUALITY_PROFILES["1080p30"], maxBitrate }, limits: VIDEO_CAPTURE_LIMITS, disabled: false, onChange,
  })));
  const field = () => Array.from(container.getElementsByTagName("input"))
    .filter(input => (input as unknown as HTMLInputElement).type === "number")[1] as unknown as HTMLInputElement;
  const lower = () => Array.from((field().parentNode as unknown as Element).getElementsByTagName("button"))[1];
  // The browser's stepper: a step that passes the minimum lands on the minimum itself.
  const stepDown = vi.fn((count: number) => {
    const next = field().valueAsNumber - count * 0.000001;
    Object.assign(field(), { valueAsNumber: next < 0.000001 ? 0.000001 : Math.round(next * 1_000_000) / 1_000_000 });
  });
  const draft = (valueAsNumber: number) => Object.assign(field(), { valueAsNumber, validity: { valid: true }, stepDown });
  try {
    await render(200_000);
    draft(0.2);
    await act(() => dispatch("click", lower()));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ maxBitrate: 100_000 });
    await render(100_000);
    draft(0.1);
    await act(() => dispatch("click", lower()));
    expect(stepDown).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
