import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EncodingExecutionControl, VideoCodecControl, VideoRateControls } from "../src/client/components/living/QualityPresets";
import { supportsSoftwareCaptureEncoding } from "../src/client/channel/app-link";
import { ShareSettings, shareEncoding, type ShareState } from "../src/client/channel/components/ShareSettings";
import type { ChannelController } from "../src/client/channel/types";
import type { SenderVideoCodec } from "../src/client/webrtc/video-codec";
import { QUALITY_PROFILES } from "../src/client/media/quality";

import { say } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

describe("Numeric quality editing group", () => {
  it("keeps common sliders separate from accepted input limits", () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(createElement(VideoRateControls, { value: QUALITY_PROFILES["1080p30"], disabled: false, onChange }));
    const inputs = html.match(/<input\b[^>]*>/g)!;
    const numbers = inputs.filter(input => input.includes('type="number"'));
    const sliders = inputs.filter(input => input.includes('type="range"'));
    for (const [index, value, max, sliderMin, sliderMax, step] of [
      [0, 30, 240, 15, 60, 5], [1, 5, 240, 2, 12, 0.5],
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
    { fps: 144, mbps: 80, returnFps: 60, returnMbps: 12 },
    { fps: 5, mbps: 0.5, returnFps: 15, returnMbps: 2 },
    { fps: 29, mbps: 5.1, returnFps: 30, returnMbps: 5 },
  ])("preserves custom values without an inaccurate slider ($fps fps, $mbps Mbps)", test => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(createElement(VideoRateControls, {
      value: { ...QUALITY_PROFILES["1080p30"], maxFramerate: test.fps, maxBitrate: test.mbps * 1_000_000 },
      disabled: false, onChange,
    }));
    const fields = html.split('<div class="lr-quality-rate">').slice(1);
    expect(fields).toHaveLength(2);
    for (const [index, value, nearest, unit] of [[0, test.fps, test.returnFps, "fps"], [1, test.mbps, test.returnMbps, "Mbps"]] as const) {
      expect(fields[index]).toContain(`value="${value}"`);
      expect(fields[index]).not.toContain('type="range"');
      expect(fields[index]).toContain('class="lr-quality-custom"');
      expect(fields[index]).toMatch(new RegExp(`<button[^>]*aria-label="[^"]*${nearest} ${unit}`));
    }
    expect(onChange).not.toHaveBeenCalled();
  });

});

it("adds AV1 and HEVC to the end of the codec row by More codecs and keeps a chosen one there", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const render = (value: "auto" | "h265", formats: SenderVideoCodec[]) => act(() => root.render(createElement(VideoCodecControl, {
    key: `${value}|${formats}`, value, formats, onChange: vi.fn(),
  })));
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  const codecs = () => buttons().flatMap(node => node.getAttribute("value") || []);
  const more = () => buttons().find(node => node.textContent === say("host.advanced.codec.more"));
  try {
    await render("auto", ["h264", "vp8"]);
    expect(more()).toBeUndefined();
    await render("auto", ["h264", "av1"]);
    expect(codecs()).toEqual(["auto", "h264"]);
    await act(() => dispatch("click", more()!));
    expect(codecs()).toEqual(["auto", "h264", "av1"]);
    await render("h265", ["h264", "vp8", "av1", "h265"]);
    expect(codecs()).toEqual(["auto", "h264", "vp8", "av1", "h265"]);
    expect(more()).toBeUndefined();
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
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

it("requires a compatible software encoder for legacy advanced encoding only", () => {
  expect(supportsSoftwareCaptureEncoding(["av1"], "av1", true)).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["h265"], "h265", true)).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["av1"], "h265", true)).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["av1", "h265"], "auto")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["av1", "h265"], "av1")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["av1", "h265"], "h265")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["h264", "av1"], "auto")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["h264", "av1"], "av1")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["vp8", "h265"], "h265")).toBe(true);
  // Windows bundles software VP8 and AV1, even without a system H.264 encoder.
  expect(supportsSoftwareCaptureEncoding(["vp8", "av1"], "av1")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["vp8", "av1"], "h265")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["h264"], "h265")).toBe(false);
  expect(supportsSoftwareCaptureEncoding(["h264"], "h264")).toBe(true);
  expect(supportsSoftwareCaptureEncoding(["h264"], "vp8")).toBe(false);
});

describe("encoding choices follow the source", () => {
  function menu(origin: "app" | "browser" | "live-app" | "live-browser" | "obs", mode: "auto" | SenderVideoCodec,
    strictEncoding?: boolean, hardwareEncodingCodecs?: SenderVideoCodec[]) {
    const live = origin.startsWith("live-") || origin === "obs";
    const native = origin === "app" || origin === "live-app";
    const codecs: SenderVideoCodec[] = ["vp8", "av1", "h265"];
    const channel = {
      appConnected: true, quality: QUALITY_PROFILES["1080p30"], videoCodecMode: mode, encodingExecution: "software",
      screenCodec: () => ({ mode, formats: codecs, editable: true }), screenQuality: vi.fn(),
      screenEncodingExecution: () => "auto", screenEncodingExecutionEditable: () => true,
      sourceAudio: vi.fn(), sourceMicrophone: vi.fn(),
    } as unknown as ChannelController;
    const sources: ShareState["sources"] = { kind: "ready", codecs, strictEncoding, hardwareEncodingCodecs, softwareEncodingCodecs: ["av1"],
      processAudio: false, processAudioExclusion: false, systemAudio: false, videoAdaptation: true, captureBorderControl: false,
      sources: [{ kind: "window", sourceId: "1", pid: 1, creationTime: "1", title: "Fixture" }] };
    const sharing = live ? { id: "share" } as ShareState["sharing"] : undefined;
    const encoding = shareEncoding(channel, sharing, sources);
    const share: ShareState = { channel, sources, sharing, encoding, roomId: "room", target: null, disabled: false,
      pending: { busy: false, source: false, quality: false, microphone: false, encoding: false }, refreshSources: vi.fn(), soundCarrier: vi.fn(), run: vi.fn(), clearError: vi.fn(),
      selectedNative: live && native ? { current: true, target: sources.sources[0]!, audio: false, showCaptureBorder: false } : undefined,
      externalInput: origin === "obs" ? { started: true } as ShareState["externalInput"] : undefined };
    const html = renderToStaticMarkup(createElement(ShareSettings, { share, id: "settings",
      source: live ? undefined : { picture: null, sound: null, native } }));
    const chip = (value: string) => html.match(/<button\b[^>]*>/g)?.find(button => button.includes(`value="${value}"`));
    return { chip, encoding, share };
  }

  it("does not blame a manual encoder when Windows cannot capture pictures", () => {
    const { share } = menu("app", "av1", true);
    if (share.sources.kind !== "ready") throw new Error("Expected a catalog");
    const html = renderToStaticMarkup(createElement(ShareSettings, { id: "settings",
      source: { native: true, picture: null, sound: null },
      share: { ...share, sources: { ...share.sources, sources: [], windowsCaptureUnavailable: true } },
    }));
    expect(share.encoding.encodingExecution).toBe("software");
    expect(html).not.toContain(say("channel.error.captureEncodingUnsupported"));
    expect(html).not.toContain('value="hardware"');
  });

  it("preserves the running share's audio exclusion when Windows cannot refresh the source list", () => {
    const { share } = menu("live-app", "auto");
    if (share.sources.kind !== "ready" || !share.selectedNative) throw new Error("Expected a running App share");
    const html = renderToStaticMarkup(createElement(ShareSettings, { id: "settings", share: {
      ...share, target: { kind: "screen", id: "share" },
      sources: { ...share.sources, sources: [], windowsCaptureUnavailable: true, systemAudio: true, processAudioExclusion: true },
      selectedNative: { ...share.selectedNative, target: { kind: "display", sourceId: "2", title: "Screen" },
        audio: true, excludeAudio: share.sources.sources[0] },
      channel: { ...share.channel, sourceAudio: () => ({
        hasAudio: true, sourceAudioAvailable: true, available: true, audible: true,
        level: 1, muted: false, canMute: true, busy: false, bitrate: 128000,
      }) },
    } }));
    expect(html).toContain(say("host.sourcePicker.excludeListFailed"));
    expect(html).not.toContain(say("host.sourcePicker.excludeMissing"));
    expect(html).toMatch(/<option value="1:1"[^>]* selected="">Fixture<\/option>/);
    expect(html).toContain(say("host.sourcePicker.refreshApplications"));
    expect(html).toContain(say("host.sourcePicker.shareComputerSound"));
  });

  it("identifies a missing App executable while listing or refreshing computer sound sources", () => {
    const { share } = menu("live-app", "auto");
    if (share.sources.kind !== "ready" || !share.selectedNative) throw new Error("Expected a running App share");
    const render = (sources: ShareState["sources"]) => renderToStaticMarkup(createElement(ShareSettings, { id: "settings",
      share: { ...share, sources, target: { kind: "screen", id: "share" },
        selectedNative: { ...share.selectedNative!, target: { kind: "display", sourceId: "1", title: "Screen" } },
        channel: { ...share.channel, sourceAudio: () => ({
          hasAudio: false, sourceAudioAvailable: false, available: false, audible: false,
          level: 1, muted: false, canMute: false, busy: false, bitrate: 0,
        }) } },
    }));
    const missing = say("channel.error.captureWorkerExecutableMissing");
    expect(render({ kind: "failed", error: "capture_worker_executable_missing" })).toContain(missing);
    expect(render({ ...share.sources, systemAudio: true, refresh: "workerMissing" })).toContain(missing);
    expect(render({ kind: "failed", error: "capture_targets_failed" })).toContain(say("host.sourcePicker.failed"));
  });

  it("hides execution for Auto and non-App sources even with a retained software choice", () => {
    const auto = menu("app", "auto", true);
    expect(auto.encoding.encodingExecution).toBe("auto");
    expect(auto.chip("software")).toBeUndefined();
    expect(menu("live-app", "auto", true).chip("hardware")).toBeUndefined();
    for (const origin of ["browser", "live-browser", "obs"] as const) {
      expect(menu(origin, "vp8", true).chip("hardware")).toBeUndefined();
    }
    expect(menu("live-browser", "av1", false).chip("av1")).not.toContain("aria-disabled");
  });

  it.each(["app", "live-app"] as const)("limits advanced formats and hardware to a strict %s", origin => {
    const legacy = menu(origin, "av1");
    for (const value of ["hardware", "av1", "h265"]) {
      expect(legacy.chip(value)).toContain('aria-disabled="true"');
      expect(legacy.chip(value)).toContain(say("channel.error.strictEncodingUnsupported"));
    }
    const strict = menu(origin, "av1", true, ["h265"]);
    expect(strict.chip("av1")).not.toContain("aria-disabled");
    expect(strict.chip("software")).not.toContain("aria-disabled");
    expect(strict.chip("hardware")).toContain('aria-disabled="true"');
    expect(menu(origin, "h265", true, ["h265"]).chip("hardware")).not.toContain("aria-disabled");
    expect(menu(origin, "vp8", true, []).chip("hardware")).toContain('aria-disabled="true"');
    expect(menu(origin, "av1", true).chip("hardware")).not.toContain("aria-disabled");
  });
});

it("retains a software preference and explains how to recover after the codec changes", () => {
  const render = (value: "software" | "auto") =>
    renderToStaticMarkup(createElement(EncodingExecutionControl, { value, softwareAvailable: false, onChange: vi.fn() }));
  const conflict = render("software");
  expect(conflict).toMatch(/<button[^>]*value="software"[^>]*aria-pressed="true"[^>]*aria-disabled="true"/);
  expect(conflict).toContain(say("host.sourcePicker.softwareUnavailable"));
  expect(render("auto")).not.toContain(say("host.sourcePicker.softwareUnavailable"));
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
    disabled: false, onChange,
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

it("a rate button step that would pass the minimum is not taken", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onChange = vi.fn();
  const render = (maxBitrate: number) => act(() => root.render(createElement(VideoRateControls, {
    value: { ...QUALITY_PROFILES["1080p30"], maxBitrate }, disabled: false, onChange,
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
