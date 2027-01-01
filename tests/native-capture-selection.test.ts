import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ObsSteps } from "../src/client/channel/components/ChannelExternalInput";
import { shareEncoding, type ShareState } from "../src/client/channel/components/ShareSettings";
import { ShareSourcePicker } from "../src/client/channel/components/ShareSourcePicker";
import { AudioExclusionSelect } from "../src/client/components/living/AudioExclusionSelect";
import { CameraSources } from "../src/client/components/living/CameraSources";
import { Stage } from "../src/client/channel/stage";
import type { ChannelApp } from "../src/client/channel/app-link";
import { QUALITY_PROFILES } from "../src/client/media/quality";
import type { ChannelController } from "../src/client/channel/types";
import { channelErrorPresentation } from "../src/client/ui/error-presentation";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";
import { renderSourcePicker, renderWideSourcePicker, sourcePicker } from "./fixtures/source-picker";

import {
  audioApplications,
  audioApplicationKey,
  nativeCaptureTargetKey,
} from "../src/client/native/capture-selection";
import type {
  NativeCaptureTarget,
} from "../src/client/native/wire";

function target(
  title: string,
  sourceId: string,
): Extract<NativeCaptureTarget, { kind: "window" }> {
  return {
    kind: "window",
    title,
    sourceId,
    pid: 10,
    creationTime: "123456",
  };
}

it("retires window thumbnails across OBS, a new catalog, cloaking and a reused window ID", async () => {
  const { useNativeSources } = await import("../src/client/channel/components/use-native-sources");
  setCopy({ lang: "en" });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const visible = new Set<() => void>();
  vi.stubGlobal("IntersectionObserver", class {
    readonly show: () => void;
    constructor(notify: (entries: Array<{ isIntersecting: boolean }>) => void) {
      this.show = () => notify([{ isIntersecting: true }]);
    }
    observe() { visible.add(this.show); }
    disconnect() { visible.delete(this.show); }
  });
  const { root, container, dispatch } = mountReactDOM();
  const make = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation(name => Object.assign(make(name), { scrollTo() {} }));
  const pending: { signal?: AbortSignal; finish(value: string | null): void }[] = [];
  const onPreview = (_: NativeCaptureTarget, signal?: AbortSignal) =>
    new Promise<string | null>(finish => pending.push({ signal, finish }));
  const external = { steps: null, status: null, ready: false, onOpen: vi.fn(), onLeave: vi.fn(), onStart() {} };
  const onNative = vi.fn();
  let entry = target("First", "12");
  let cloakedWindows: Set<string> | undefined;
  const nativeSources = async () => ({
    sources: [entry], cloakedWindows, codecs: ["h264" as const], softwareEncodingCodecs: [], processAudio: false,
    systemAudio: false, processAudioExclusion: false, videoAdaptation: true, captureBorderControl: false,
  });
  let refresh!: () => void;
  function Picker() {
    const query = useNativeSources({ appConnected: true, nativeSources }, true, false);
    refresh = query.refresh;
    return sourcePicker({ nativeSources: query.sources, onPreview, onNative, external,
      browserSupported: false, cameraSupported: false, onRefresh: refresh });
  }
  const show = () => act(async () => { for (const emit of [...visible]) emit(); });
  const tab = (value: string) => act(async () => dispatch("click", Array.from(container.getElementsByTagName("button"))
    .find(b => b.getAttribute("data-source-tab") === value)!));
  const pixels = () => Array.from(container.getElementsByTagName("img"), img => img.getAttribute("src"));
  try {
    await act(async () => root.render(createElement(Picker)));
    await show();
    expect(pending).toHaveLength(1);
    await tab("external");
    expect(pending[0].signal?.aborted).toBe(true);
    await tab("window");
    await show();
    expect(external.onOpen).toHaveBeenCalledOnce();
    expect(external.onLeave).toHaveBeenCalledOnce();
    expect(pending).toHaveLength(2);
    await act(async () => pending[1].finish("data:image/jpeg;base64,Yg=="));
    await act(async () => pending[0].finish("data:image/jpeg;base64,YQ=="));
    expect(pixels()).toEqual(["data:image/jpeg;base64,Yg=="]);
    await act(async () => root.render(createElement(Picker)));
    await show();
    expect(pending).toHaveLength(2);
    expect(pixels()).toEqual(["data:image/jpeg;base64,Yg=="]);
    entry = { ...entry, title: "Second" };
    await act(async () => { refresh(); });
    expect(container.textContent).toContain("Second");
    expect(pixels()).toEqual([]);
    await show();
    expect(pending).toHaveLength(3);
    entry = { ...entry, creationTime: "9999" };
    await act(async () => { refresh(); });
    expect(pending[2].signal?.aborted).toBe(true);
    await show();
    expect(pending).toHaveLength(4);
    await act(async () => pending[2].finish("data:image/jpeg;base64,Yw=="));
    expect(pixels()).toEqual([]);
    // The same window can move away and come back while a still is on its way.
    cloakedWindows = new Set([entry.sourceId]);
    await act(async () => { refresh(); });
    expect(pending[3].signal?.aborted).toBe(true);
    await show();
    expect(pending).toHaveLength(4);
    cloakedWindows = undefined;
    await act(async () => { refresh(); });
    await show();
    await act(async () => pending[3].finish("data:image/jpeg;base64,ZA=="));
    expect(pixels()).toEqual([]);
    await act(async () => pending[4].finish(null));
    expect(pending).toHaveLength(5);
    const card = Array.from(container.getElementsByTagName("button")).find(b => b.getAttribute("data-native-source") === nativeCaptureTargetKey(entry))!;
    await act(() => dispatch("focusin", card));
    expect(pending).toHaveLength(6);
    await act(async () => pending[5].finish("data:image/jpeg;base64,ZQ=="));
    expect(pixels()).toEqual(["data:image/jpeg;base64,ZQ=="]);
    expect(onNative).not.toHaveBeenCalled();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

describe("native capture source selection", () => {
  const game = target("My Game", "1");
  afterEach(() => setCopy({ lang: "en" }));

  it("groups owned WebView windows by their audio root without merging independent page players", () => {
    const main = { ...target("Piik", "1"), audioGroup: "20:200" };
    const popout = { ...target("Room tools", "2"), audioGroup: "20:200" };
    const player = { ...target("Video page", "3"), audioGroup: "30:300" };
    const external = { ...target("External browser", "4"), pid: 40 };
    const externalOtherWindow = { ...external, sourceId: "5" };
    const grouped = audioApplications([main, popout, player, external, externalOtherWindow]);
    expect(grouped).toEqual([popout, player, externalOtherWindow]);
    expect(audioApplicationKey(main)).not.toBe(audioApplicationKey(player));
    expect(nativeCaptureTargetKey(main)).toBe("window:1:10:123456");
    const html = renderToStaticMarkup(createElement(AudioExclusionSelect, {
      sources: [main, player], value: main, onChange() {},
    }));
    expect(html).toContain('value="20:200" selected=""');
    expect(html).toContain('value="30:300"');
  });

  it("keeps a cloaked application's sound exclusion without offering its window as a picture", () => {
    const nativeSources = {
      kind: "ready" as const,
      sources: [game, { kind: "display" as const, sourceId: game.sourceId, title: "Screen" }],
      processAudio: true, systemAudio: true, processAudioExclusion: true,
      cloakedWindows: new Set([game.sourceId]),
    };
    const card = `data-native-source="${nativeCaptureTargetKey(game)}"`;
    expect(renderWideSourcePicker({ nativeSources, initialTab: "window" })).not.toContain(card);
    const display = renderWideSourcePicker({ nativeSources, initialTab: "display", initialAudio: true, initialExcludeAudio: game });
    expect(display).toContain('data-native-source="display:1"');
    expect(display).toContain(`value="${audioApplicationKey(game)}" selected=""`);
    expect(display).not.toContain(t("en", "host.sourcePicker.excludeMissing"));
    expect(renderWideSourcePicker({ nativeSources: { ...nativeSources, cloakedWindows: undefined }, initialTab: "window" })).toContain(card);
  });

  it("lets a host clear a previous exclusion when the App only offers system audio", () => {
    setCopy({ lang: "en" });
    const html = renderWideSourcePicker({
      nativeSources: { kind: "ready", sources: [game, { kind: "display", sourceId: "2", title: "Screen" }],
        processAudio: false, systemAudio: true, processAudioExclusion: false },
      initialTab: "display", initialAudio: true, initialExcludeAudio: game,
    });
    expect(html).toMatch(/data-native-source="display:2"[^>]*disabled=""/);
    expect(html).toContain(t("en", "host.sourcePicker.excludeNone"));
    expect(html).toContain(t("en", "host.sourcePicker.excludeMissing"));
  });

  it("offers OBS only with input capability, with its steps, its state and its next action on its own page", () => {
    setCopy({ lang: "en" });
    const props = {
      nativeSources: { kind: "browser" } as const,
    };
    const unavailable = renderSourcePicker(props);
    expect(unavailable).not.toContain('data-source-tab="external"');
    const supported = { ...props, external: { steps: createElement(ObsSteps), status: "OBS state", ready: false,
      onOpen() {}, onLeave() {}, onStart() {} } };
    const browser = renderSourcePicker(supported);
    expect(browser).toContain('data-source-tab="external"');
    expect(browser).not.toContain("OBS state");
    const external = renderSourcePicker({ ...supported, initialTab: "external" });
    expect(external).toMatch(/data-source-tab="external"[^>]*aria-selected="true"/);
    // Its foot starts the share with every source's button, which waits for the values.
    expect(external).toMatch(/<footer class="lr-source-picker-foot"><span role="status">OBS state<\/span><button[^>]*disabled/);
    expect(external).toContain(t("en", "screen.obsStepService"));
    expect(external).toContain(t("en", "screen.obsStepFieldsPending"));
    expect(external).toMatch(/<footer class="lr-source-picker-foot"><span role="status">OBS state<\/span>/);
    expect(external).not.toContain(t("en", "host.sourcePicker.empty"));
    // OBS sets its own picture and sound: the page lists what it must send and where the rest is set, with its guide.
    expect(external).toContain(t("en", "screen.obsVideoEncoderValue"));
    expect(external).toContain(t("en", "screen.obsQualityHelp"));
    expect(external).toContain(t("en", "diagnosis.guide.obs"));
  });

  it("reuses live ShareSettings when switching a Browser share, keeps OBS defaults separate, and retains standalone settings entry", async () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const { root, container, dispatch } = mountReactDOM();
    const prevDefaultView = Object.getOwnPropertyDescriptor(document, "defaultView");
    Object.defineProperty(document, "defaultView", {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        getComputedStyle: () => ({ getPropertyValue: () => "0ms" }),
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
        cancelAnimationFrame: () => {},
        HTMLIFrameElement: class {},
        ResizeObserver: class { observe() {} disconnect() {} },
        visualViewport: null,
      }),
    });
    const createElementSpy = vi.mocked(document.createElement);
    const createElementOrig = createElementSpy.getMockImplementation()!;
    createElementSpy.mockImplementation((name: string) => {
      const el = createElementOrig(name);
      return Object.assign(el, {
        scrollTo() {},
        getClientRects: () => [],
        getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
        querySelector(selector: string) {
          const match = /^input\[name="([^"]+)"\]$/.exec(selector);
          if (match) {
            return Array.from(el.getElementsByTagName("input"))
              .find(input => ((input as unknown as { name?: string }).name || input.getAttribute("name")) === match[1]) ?? null;
          }
          return null;
        },
        querySelectorAll: () => [],
      });
    });
    const sharing = {
      id: "screen-1", roomId: "room", userId: "me", sessionId: "me-s", kind: "screen" as const,
      source: { kind: "screen" as const, name: null },
      title: "My screen", paused: false, audience: [],
    };
    const setQuality = vi.fn();
    let failLiveQuality = false;
    const setScreenQuality = vi.fn(async () => {
      if (failLiveQuality) throw new Error("capture_quality_unsupported");
    });
    const channel = {
      state: { channel: { id: "ch", rooms: [{ id: "room", name: "Room", available: true }] }, publications: [sharing], watchActivities: [], voice: [] },
      sessionId: "me-s",
      connection: "connected" as const,
      ownedScreens: new Set([sharing.id]),
      watchPlayers: new Map(),
      pending: new Set<string>(),
      appConnected: false,
      captureSystemPicker: false,
      externalScreenInputAvailable: true,
      captureOptions: { audio: true, showCaptureBorder: false, showCursor: true },
      quality: QUALITY_PROFILES["720p30"],
      videoCodecMode: "auto" as const,
      encodingExecution: "auto" as const,
      streams: new Map(),
      nativeCaptureRequest: () => undefined,
      nativeCaptureSelection: () => undefined,
      externalInput: () => undefined,
      sourceSelectionCommitting: () => false,
      browserCapturePreparation: () => undefined,
      soundCarrier: () => undefined,
      screenCodec: () => ({ mode: "auto" as const, formats: ["h264", "vp8"], editable: true }),
      screenQuality: () => ({ requested: QUALITY_PROFILES["1080p30"], applied: QUALITY_PROFILES["1080p30"] }),
      screenEncodingExecution: () => "auto" as const,
      screenEncodingExecutionEditable: () => false,
      sourceAudio: () => undefined,
      sourceMicrophone: () => undefined,
      sourceMicrophones: async () => [],
      nativeSources: async () => ({ sources: [] }),
      nativePreview: async () => null,
      cameraPreviews: undefined,
      setCaptureOptions: () => {},
      setQuality,
      setScreenQuality,
      setScreenCodec: async () => { throw new Error("capture_codec_not_negotiated"); },
      startScreen: async () => { throw new Error("video_codec_unsupported"); },
      startNativeScreen: async () => {},
      prepareExternalScreen: async () => {},
      releaseExternalScreen: async () => {},
    } as unknown as ChannelController;
    const makeShare = (overrides: Partial<ShareState> = {}): ShareState => {
      const sources = { kind: "browser" as const };
      return {
        channel, roomId: "room", target: { kind: "screen", id: sharing.id }, sharing,
        pending: { source: false, busy: false, quality: false, microphone: false, encoding: false },
        disabled: false, sources, refreshSources() {},
        encoding: shareEncoding(channel, sharing, sources),
        soundCarrier: () => undefined, error: undefined, clearError() {},
        run: operation => { void operation().catch((error: Error) => root.render(renderPicker(makeShare({ error: error.message })))); },
        ...overrides,
      };
    };
    const onStart = vi.fn<(operation: () => Promise<void>) => void>();
    const renderPicker = (share: ShareState) => createElement(ShareSourcePicker, {
      share, id: "switch-picker", anchor: createRef<HTMLElement>(), panel: createRef<HTMLDivElement>(),
      open: true, onOpenChange() {}, returnFocus: () => null, roomName: "Room", title: "Switch source",
      switching: !!share.sharing, onStart, onStartExternal() {}, onWatch() {}, onClose() {},
    });
    const clickPreset = async (label: string) => {
      const btn = Array.from(container.getElementsByTagName("button"))
        .find(el => el.getAttribute("aria-label")?.includes(label) || el.textContent?.includes(label));
      expect(btn).toBeDefined();
      await act(async () => { dispatch("click", btn!); });
    };
    try {
      vi.stubGlobal("RTCPeerConnection", class {});
      vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: vi.fn() } });
      for (const replacing of [false, true]) {
        const next = makeShare(replacing ? {} : { sharing: undefined, target: { kind: "add", id: "new" } });
        next.encoding.codecMode = "av1";
        await act(async () => { root.render(renderPicker(next)); });
        await clickPreset(t("en", "host.sourcePicker.browser"));
        const [start] = onStart.mock.calls.at(-1)!;
        const code = await start().catch(error => error.message);
        expect(channelErrorPresentation(code, (key, vars) => t("en", key, vars)).message)
          .toBe(t("en", replacing ? "channel.error.codecChangeFailed" : "channel.error.codecStartFailed", { codec: "AV1" }));
      }

      // Live Browser share: preset writes to setScreenQuality, errors surface inline, and pending.encoding disables switching.
      await act(async () => { root.render(renderPicker(makeShare())); });
      const moreBtn = Array.from(container.getElementsByTagName("button"))
        .find(el => el.getAttribute("class")?.includes("lr-source-picker-settings"));
      expect(moreBtn).toBeDefined();
      await act(async () => { dispatch("click", moreBtn!); });
      await clickPreset("720p");
      expect(setScreenQuality).toHaveBeenCalledWith("screen-1", expect.objectContaining({ maxBitrate: QUALITY_PROFILES["720p30"].maxBitrate }));
      expect(setQuality).not.toHaveBeenCalled();

      failLiveQuality = true;
      await clickPreset("1080p 60");
      await act(async () => { await Promise.resolve(); });
      expect(setScreenQuality).toHaveBeenCalledTimes(2);
      expect(Array.from(container.getElementsByTagName("p")).some(el => el.getAttribute("role") === "alert")).toBe(true);

      const vp8 = Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("value") === "vp8")!;
      Object.assign(vp8, { blur() {} });
      await act(async () => { dispatch("click", vp8); });
      expect(container.textContent).toContain(t("en", "channel.error.codecChangeFailed", { codec: "VP8" }));

      // Picture and codec edits publish the same video settings. Only one kind can be in flight.
      await act(async () => {
        root.render(renderPicker(makeShare({
          pending: { source: false, busy: false, quality: true, microphone: false, encoding: false },
        })));
      });
      expect(vp8.getAttribute("aria-disabled")).toBe("true");
      // Live encoding update disables source switching inside the picker.
      await act(async () => {
        root.render(renderPicker(makeShare({
          pending: { source: false, busy: false, quality: false, microphone: false, encoding: true },
        })));
      });
      const presets = Array.from(container.getElementsByTagName("button"))
        .filter(el => el.getAttribute("class")?.split(" ").includes("lr-tile") && el.getAttribute("aria-label")?.endsWith("fps"));
      expect(presets.length).toBeGreaterThan(0);
      expect(presets.every(el => el.hasAttribute("disabled"))).toBe(true);
      const backBtn = Array.from(container.getElementsByTagName("button"))
        .find(el => el.getAttribute("aria-label") === t("en", "common.back"));
      expect(backBtn).toBeDefined();
      await act(async () => { dispatch("click", backBtn!); });
      const browserOption = Array.from(container.getElementsByTagName("button"))
        .find(el => el.getAttribute("class")?.includes("lr-source-option is-action"));
      expect(browserOption?.hasAttribute("disabled")).toBe(true);

      // Switching from OBS edits next-share defaults (setQuality), never setScreenQuality.
      setScreenQuality.mockClear();
      setQuality.mockClear();
      await act(async () => {
        root.render(renderPicker(makeShare({
          externalInput: { publicationId: sharing.id, captureId: "obs-1", state: "live" } as never,
        })));
      });
      const moreObs = Array.from(container.getElementsByTagName("button"))
        .find(el => el.getAttribute("class")?.includes("lr-source-picker-settings"));
      expect(moreObs).toBeDefined();
      await act(async () => { dispatch("click", moreObs!); });
      await clickPreset("1080p 30");
      expect(setQuality).toHaveBeenCalledWith(expect.objectContaining({ maxBitrate: QUALITY_PROFILES["1080p30"].maxBitrate }));
      expect(setScreenQuality).not.toHaveBeenCalled();
    } finally {
      try {
        await act(async () => { root.unmount(); });
      } finally {
        if (prevDefaultView) Object.defineProperty(document, "defaultView", prevDefaultView);
        else delete (document as { defaultView?: unknown }).defaultView;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    }
  });

  it("shows one system chooser for picker-only Apps instead of duplicate desktop tabs", () => {
    setCopy({ lang: "en" });
    const html = renderSourcePicker({
      nativeSources: { kind: "ready", sources: [{ kind: "picker", sourceId: "1", title: "Choose on device" }], processAudio: false, systemAudio: true }, systemPicker: true,
    });
    expect(html).toMatch(/data-source-tab="picker"[^>]*aria-selected="true"/);
    expect(html).not.toContain('data-source-tab="window"');
    expect(html).not.toContain('data-source-tab="display"');
    expect(html).toContain('data-source-tab="browser"');
    expect(html).toContain('data-source-tab="camera"');
    expect(html).toContain(t("en", "host.sourcePicker.systemAction"));
    expect(html).toContain('class="lr-source-option is-action"');
    expect(html).not.toContain('class="lr-source-option-preview"');
  });

  it("keeps an explicitly selected system chooser while refreshing without offering stale sources", () => {
    setCopy({ lang: "en" });
    const html = renderSourcePicker({
      nativeSources: { kind: "loading" }, systemPicker: true,
      initialTab: "picker",
    });
    expect([...html.matchAll(/data-source-tab="([^"]+)"/g)].map(match => match[1]))
      .toEqual(["browser", "camera", "picker"]);
    expect(html).toMatch(/data-source-tab="picker"[^>]*aria-selected="true"/);
    expect(html).toContain(`role="status" aria-label="${t("en", "host.sourcePicker.loading")}"`);
    expect(html).not.toContain('class="lr-source-option is-action"');
    expect(html).not.toContain('data-camera-source=');
  });

  it("keeps the system chooser's error and retry visible after refresh fails", () => {
    setCopy({ lang: "en" });
    const html = renderSourcePicker({
      nativeSources: { kind: "failed" }, systemPicker: true, initialTab: "picker",
    });
    expect(html).toMatch(/data-source-tab="picker"[^>]*aria-selected="true"/);
    expect(html).toContain(t("en", "host.sourcePicker.failed"));
    const refresh = html.match(/<button\b[^>]*aria-label="Refresh sharing sources"[^>]*>/)?.[0];
    expect(refresh).toBeDefined();
    expect(refresh).not.toContain("disabled");
    expect(html).not.toContain(t("en", "host.sourcePicker.systemAction"));
  });

  it("keeps enumerated cameras selectable while optional thumbnails load", () => {
    const props = {
      sources: [{ id: "front", label: "Front camera", preview: null }],
      busy: true, error: null, selected: "", onSelect: () => {}, onCommit: () => {}, onRefresh: () => {},
    };
    const html = renderToStaticMarkup(createElement(CameraSources, { ...props, disabled: false }));
    expect(html).toContain('data-camera-source="front"');
    expect(html).not.toContain('disabled=""');
    expect(renderToStaticMarkup(createElement(CameraSources, { ...props, disabled: true })))
      .toContain('disabled=""');
  });

  it("keeps pending native selection from implicitly opening a mobile camera", () => {
    const pending = renderSourcePicker({ nativeSources: { kind: "loading" }, initialTab: "window" });
    expect(pending).toMatch(/aria-selected="true"[^>]*data-source-tab="window"|data-source-tab="window"[^>]*aria-selected="true"/);
    const explicit = renderSourcePicker({ nativeSources: { kind: "loading" }, initialTab: "camera" });
    expect(explicit).toMatch(/aria-selected="true"[^>]*data-source-tab="camera"|data-source-tab="camera"[^>]*aria-selected="true"/);
  });

  it("uses the complete window identity as the UI key", () => {
    expect(nativeCaptureTargetKey(game)).toBe("window:1:10:123456");
    expect(
      nativeCaptureTargetKey({ ...game, creationTime: "654321" }),
    ).not.toBe(nativeCaptureTargetKey(game));
    expect(
      nativeCaptureTargetKey({
        kind: "display",
        sourceId: "2",
        title: "Display 1",
      }),
    ).toBe("display:2");
  });

  it("keeps a missing exclusion selected and distinguishes a restarted process", () => {
    setCopy({ lang: "en" });
    const restarted = { ...game, creationTime: "654321" };
    const html = renderToStaticMarkup(createElement(AudioExclusionSelect, {
      sources: [restarted, { ...restarted, sourceId: "2" }],
      value: game, onChange: () => {},
    }));
    expect(html).toMatch(/<option value="10:123456" disabled="" selected="">/);
    expect(html.match(/<option value="10:654321"/g)).toHaveLength(1);
    expect(html).not.toMatch(/<option value="" selected="">/);
  });

  it.each(["en", "zh"] as const)("explains a software-only conflict without hiding browser capture (%s)", lang => {
    setCopy({ lang });
    const props = {
      nativeSources: { kind: "unsupported", reason: "software" } as const,
    };
    const render = (initialTab: "window" | "browser") =>
      renderSourcePicker({ ...props, initialTab });
    const native = render("window");
    expect(native).toContain(t(lang, "host.sourcePicker.softwareUnavailable"));
    expect(native).not.toContain(t(lang, "host.sourcePicker.unsupported"));
    expect(render("browser")).not.toContain(t(lang, "host.sourcePicker.softwareUnavailable"));
  });

  it.each(["unavailable", "unsupported", "failed"] as const)("does not describe %s as an empty list or block Browser capture", (kind) => {
    for (const lang of ["en", "zh"] as const) {
      setCopy({ lang });
      const props = {
        nativeSources: { kind },
      };
      const nativeTab = renderSourcePicker(props);
      if (kind === "unavailable") {
        expect(nativeTab).not.toContain('data-source-tab="window"');
        expect(nativeTab).not.toContain('data-source-tab="display"');
        expect(nativeTab).toMatch(/data-source-tab="browser"[^>]*aria-selected="true"/);
      }
      if (kind === "unavailable") expect(nativeTab.replaceAll("&#x27;", "'")).toContain(t(lang, "channel.error.appDisconnected"));
      else expect(nativeTab.replaceAll("&#x27;", "'")).toContain(t(lang, `host.sourcePicker.${kind}`));
      expect(nativeTab).not.toContain(t(lang, "host.sourcePicker.empty"));
      expect(nativeTab).not.toMatch(/class="lr-source-picker-refresh"[^>]*disabled=""/);
      const browserTab = renderSourcePicker({ ...props, initialTab: "browser" });
      expect(browserTab).toContain(`aria-label="${t(lang, "host.sourcePicker.browser")}"`);
      const browserCopy = browserTab.replaceAll("&#x27;", "'");
      expect(browserCopy).not.toContain('role="status"');
      expect(browserTab).not.toMatch(/class="lr-source-option is-action"[^>]*disabled=""/);
    }
  });

  it.each(["browser", "window"] as const)("keeps Browser and Camera reachable during discovery with initial %s preference", initialTab => {
    setCopy({ lang: "en" });
    const html = renderSourcePicker({
      nativeSources: { kind: "loading" }, initialTab,
    });
    expect(html).toMatch(new RegExp(`data-source-tab="${initialTab}"[^>]*aria-selected="true"`));
    expect(html).not.toMatch(/data-source-tab="browser"[^>]*disabled=""/);
    expect(html).not.toContain("lr-brand-loader");
    expect(html).not.toMatch(/class="lr-source-picker-close"[^>]*disabled=""/);
  });

  it("offers refresh and only available Browser capture on Windows capture failure", () => {
    const nativeSources = { kind: "ready" as const, sources: [], windowsCaptureUnavailable: true, processAudio: true, systemAudio: true,
      captureCursorControl: true, captureBorderControl: true, renderEndpoints: [{ id: "fixture", label: "Fixture speakers" }] };
    for (const lang of ["en", "zh", "zh-Hant", "ja", "ko"] as const) {
      setCopy({ lang });
      const alternative = t(lang, "host.sourcePicker.windowsBrowser");
      const retry = t(lang, "host.sourcePicker.windowsRetry");
      expect(alternative).toContain(t(lang, "host.sourcePicker.tab.browser"));
      expect(alternative).toContain(t(lang, "host.sourcePicker.browser"));
      for (const initialTab of ["window", "display"] as const) {
        const html = renderWideSourcePicker({ nativeSources, initialTab, switching: true });
        expect(html).toContain(alternative);
        expect(html).not.toContain(t(lang, "host.sourcePicker.showCursor"));
        expect(html).not.toContain("Fixture speakers");
        expect(html).toContain("lr-source-picker-refresh");
        expect(html).not.toContain(t(lang, "host.sourcePicker.empty"));
        expect(renderSourcePicker({ nativeSources, initialTab, switching: true, browserSupported: false })).toContain(retry);
        expect(renderSourcePicker({ nativeSources: { ...nativeSources, browserFallback: false }, initialTab })).toContain(retry);
        expect(renderSourcePicker({ nativeSources, initialTab, selectionDisabled: true })).toContain(retry);
      }
      for (const initialTab of ["browser", "camera", "picker", "external"] as const) {
        const external = { steps: null, status: null, ready: false, onOpen() {}, onLeave() {}, onStart() {} };
        const html = renderSourcePicker({ nativeSources, initialTab, external, systemPicker: initialTab === "picker" });
        expect(html).not.toContain(alternative);
        expect(html).not.toContain(retry);
      }
      expect(renderSourcePicker({ nativeSources: { ...nativeSources, windowsCaptureUnavailable: undefined } }))
        .toContain(t(lang, "host.sourcePicker.empty"));
    }
  });

  it("shows source refresh on its own tab and retains retry after native sources disappear", () => {
    const props = {
      external: { steps: null, status: null, ready: false, onOpen() {}, onLeave() {}, onStart() {} },
    };
    const nativeSources = { kind: "failed" } as const;
    for (const initialTab of ["browser", "external"] as const) {
      expect(renderSourcePicker({ ...props, nativeSources, initialTab }))
        .not.toContain("lr-source-picker-refresh");
    }
    for (const initialTab of ["window", "display", "camera"] as const) {
      expect(renderSourcePicker({ ...props, nativeSources, initialTab }))
        .toContain("lr-source-picker-refresh");
    }
    expect(renderSourcePicker({
      ...props, nativeSources: { kind: "unavailable" }, initialTab: "window",
    })).toContain("lr-source-picker-refresh");
  });

  it("anchors hints to the relevant source or setting instead of the whole scroll area", () => {
    const html = renderSourcePicker({
      nativeSources: { kind: "ready", sources: [game], processAudio: false, systemAudio: false },
    });
    for (const name of ["lr-source-picker-list", "lr-source-picker-page"]) {
      const container = html.match(new RegExp('<div class="[^"]*\\b' + name + '\\b[^"]*"[^>]*>'))?.[0];
      expect(container).toBeDefined();
      expect(container).not.toContain("data-tooltip-controls");
    }
  });

  it.each([false, true])("keeps system audio independent of application exclusion (%s)", processAudioExclusion => {
    setCopy({ lang: "en" });
    const html = renderWideSourcePicker({
      nativeSources: { kind: "ready", sources: [{ kind: "display", sourceId: "2", title: "Display 1" }],
        processAudio: false, systemAudio: true, processAudioExclusion },
      initialTab: "display", initialAudio: true,
    });
    expect(html).toMatch(/<div class="lr-source-picker-option is-sound" data-tooltip-controls=/);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html.includes(t("en", "host.sourcePicker.excludeAudio"))).toBe(processAudioExclusion);
  });

  it("separates windows from displays while keeping Browser and Camera switching available", () => {
    const html = renderSourcePicker({
      nativeSources: {
        kind: "ready",
        sources: [game, { kind: "display", sourceId: "2", title: "Display 1" }],
        processAudio: false,
        systemAudio: true,
      },
    });
    expect(html).toContain('data-source-tab="browser"');
    expect(html).not.toMatch(/data-source-tab="browser"[^>]*disabled=""/);
    expect(html).not.toMatch(/data-source-tab="camera"[^>]*disabled=""/);
    expect(html).not.toContain('data-native-source="display:2"');
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    expect([...html.matchAll(/data-source-tab="([^"]+)"/g)].map((match) => match[1]))
      .toEqual(["browser", "camera", "window", "display"]);
    expect(html).toMatch(/data-source-tab="window"[^>]*aria-selected="true"/);
  });

  it("offers only Browser and Camera without an App, defaulting to Browser", () => {
    setCopy({ lang: "en" });
    const html = renderSourcePicker({ nativeSources: { kind: "browser" } });
    expect([...html.matchAll(/data-source-tab="([^"]+)"/g)].map((match) => match[1]))
      .toEqual(["browser", "camera"]);
    expect(html).toMatch(/data-source-tab="browser"[^>]*aria-selected="true"/);
    expect(html).not.toMatch(/data-source-tab="camera"[^>]*disabled=""/);
    expect(html).not.toContain('role="status"');
  });

  it("retains the platform-owned combined source picker", () => {
    const html = renderSourcePicker({
      nativeSources: {
        kind: "ready",
        sources: [{ kind: "picker", sourceId: "1", title: "System picker" }],
        processAudio: false,
        systemAudio: true,
      },
    });
    expect(html).toContain('data-native-source="picker:1"');
    expect(html).toContain('aria-checked="true"');
  });

  it.each(["browser", "window"] as const)("blocks %s confirmation during owning page work while retaining cancel", (initialTab) => {
    setCopy({ lang: "en" });
    const html = renderSourcePicker({
      nativeSources: { kind: "ready", sources: [game], processAudio: false, systemAudio: false },
      initialTab, selectionDisabled: true,
    });
    expect(html).toMatch(/class="lr-source-option(?: is-action)?"[^>]*disabled=""/);
    expect(html).not.toMatch(/class="lr-source-picker-close"[^>]*disabled=""/);
  });

  it.each(["en", "zh"] as const)("offers the requested border preference only for supported native capture in %s", (lang) => {
    setCopy({ lang });
    const render = (supported: boolean | undefined, initialTab: "window" | "display" | "browser", initialShowCaptureBorder?: boolean) =>
      renderWideSourcePicker({
        nativeSources: { kind: "ready", sources: [game], processAudio: true, systemAudio: true, captureBorderControl: supported },
        initialTab, initialShowCaptureBorder,
      });
    const label = t(lang, "host.sourcePicker.showCaptureBorder");
    for (const tab of ["window", "display"] as const) {
      expect(render(true, tab)).toContain('aria-checked="false" aria-label="' + label);
      expect(render(true, tab, true)).toContain('aria-checked="true" aria-label="' + label);
      expect(render(true, tab)).toContain(t(lang, "host.sourcePicker.showCaptureBorderHint"));
      expect(render(false, tab, true)).not.toContain(label);
      expect(render(undefined, tab, true)).not.toContain(label);
    }
    expect(render(true, "browser", true)).not.toContain(label);
  });
  it.each(["en", "zh"] as const)("shows the active cursor preference only on advertised App display/window capture in %s", lang => {
    setCopy({ lang });
    const label = t(lang, "host.sourcePicker.showCursor");
    const render = (captureCursorControl: boolean | undefined, initialTab: "window" | "display" | "browser" | "picker", initialShowCursor?: boolean) =>
      renderWideSourcePicker({
        nativeSources: { kind: "ready", sources: initialTab === "picker" ? [{ kind: "picker", title: "System picker", sourceId: "0" }] : [game],
          processAudio: true, systemAudio: true, captureCursorControl },
        initialTab, initialShowCursor,
      });
    for (const tab of ["display", "window"] as const) {
      expect(render(true, tab)).toContain('aria-checked="true" aria-label="' + label + '"');
      expect(render(true, tab, false)).toContain('aria-checked="false" aria-label="' + label + '"');
      expect(render(false, tab, true)).not.toContain(label);
      expect(render(undefined, tab)).not.toContain(label);
    }
    expect(render(true, "browser")).not.toContain(label);
    expect(render(true, "picker")).not.toContain(label);
  });

  it("marks the active native source in ShareSourcePicker, blocks unchanged same-source switch, and re-enables on option change or another source", async () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    const { root, container, dispatch } = mountReactDOM();
    const prevDefaultView = Object.getOwnPropertyDescriptor(document, "defaultView");
    Object.defineProperty(document, "defaultView", {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        getComputedStyle: () => ({ getPropertyValue: () => "0ms" }),
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
        cancelAnimationFrame: () => {},
        HTMLIFrameElement: class {},
        ResizeObserver: class { observe() {} disconnect() {} },
        IntersectionObserver: class { observe() {} disconnect() {} },
        visualViewport: null,
      }),
    });
    const createElementSpy = vi.mocked(document.createElement);
    const createElementOrig = createElementSpy.getMockImplementation()!;
    createElementSpy.mockImplementation((name: string) => {
      const el = createElementOrig(name);
      return Object.assign(el, {
        scrollTo() {},
        getClientRects: () => [],
        getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
        querySelector: () => null,
        querySelectorAll: () => [],
      });
    });
    const displayA: Extract<NativeCaptureTarget, { kind: "display" }> = { kind: "display", sourceId: "disp-1", title: "Primary Display" };
    const displayB: Extract<NativeCaptureTarget, { kind: "display" }> = { kind: "display", sourceId: "disp-2", title: "Secondary Display" };
    const sharing = {
      id: "screen-1", roomId: "room", userId: "me", sessionId: "me-s", kind: "screen" as const,
      source: { kind: "screen" as const, name: "Primary Display" },
      title: "Primary Display", paused: false, audience: [],
    };
    const currentSelection = { target: displayA, audio: true, showCaptureBorder: false, showCursor: true };
    const startNativeScreen = vi.fn(async () => {});
    const onClose = vi.fn();
    const channel = {
      state: { channel: { id: "ch", rooms: [{ id: "room", name: "Room", available: true }] }, publications: [sharing], watchActivities: [], voice: [] },
      sessionId: "me-s", connection: "connected" as const, ownedScreens: new Set([sharing.id]), watchPlayers: new Map(), pending: new Set<string>(),
      appConnected: true, captureSystemPicker: false, externalScreenInputAvailable: false,
      captureOptions: { audio: true, showCaptureBorder: false, showCursor: true },
      quality: QUALITY_PROFILES["720p30"], videoCodecMode: "auto" as const, encodingExecution: "auto" as const,
      streams: new Map(), cameraPreviews: vi.fn(async () => {}),
      nativeSources: vi.fn(), nativePreview: vi.fn(async () => null),
      nativeCaptureRequest: () => undefined,
      nativeCaptureSelection: () => ({ ...currentSelection, current: true }),
      externalInput: () => undefined, sourceSelectionCommitting: () => false, browserCapturePreparation: () => undefined,
      soundCarrier: () => undefined, screenCodec: () => undefined, screenQuality: () => undefined,
      screenEncodingExecution: () => undefined, screenEncodingExecutionEditable: () => false,
      sourceAudio: () => undefined, sourceMicrophone: () => undefined, sourceMicrophones: vi.fn(async () => []),
      startScreen: vi.fn(async () => {}), startNativeScreen, setCaptureOptions: vi.fn(),
      setQuality: vi.fn(), setScreenQuality: vi.fn(), setVideoCodecMode: vi.fn(), setScreenCodec: vi.fn(),
      setEncodingExecution: vi.fn(), setScreenEncodingExecution: vi.fn(),
      setSourceAudio: vi.fn(), setSourceMicrophone: vi.fn(),
      prepareExternalScreen: vi.fn(async () => {}), releaseExternalScreen: vi.fn(async () => {}),
    } as unknown as ChannelController;
    const sources = {
      kind: "ready" as const,
      sources: [game, displayA, displayB],
      processAudio: true, systemAudio: true, processAudioExclusion: false, captureBorderControl: false, captureCursorControl: true,
      codecs: ["h264" as const], softwareEncodingCodecs: [], videoAdaptation: true,
    };
    const share: ShareState = {
      channel, roomId: "room", target: { kind: "screen", id: sharing.id }, sharing,
      selectedNative: { ...currentSelection, current: true },
      pending: { source: false, busy: false, quality: false, microphone: false, encoding: false },
      disabled: false, sources, refreshSources: () => {}, encoding: shareEncoding(channel, sharing, sources),
      soundCarrier: () => undefined, run: operation => { void operation(); }, clearError() {},
    };
    const buttons = () => Array.from(container.getElementsByTagName("button"));
    const findCard = (key: string) => buttons().find(b => b.getAttribute("data-native-source") === key)!;
    const switchButton = () => buttons().find(b => b.getAttribute("aria-label") === t("en", "host.sourcePicker.switch"))!;
    const statusText = () => Array.from(container.getElementsByTagName("span"))
      .find(s => s.getAttribute("role") === "status")?.textContent ?? "";
    const isDisabled = (el: Element) => el.hasAttribute("disabled") || Boolean((el as unknown as { disabled?: boolean }).disabled);
    try {
      const renderPicker = (share: ShareState) => act(() => root.render(createElement(ShareSourcePicker, {
        share, id: "switch-picker", anchor: createRef<HTMLDivElement>(), panel: createRef<HTMLDivElement>(), open: true,
        onOpenChange: () => {}, returnFocus: () => null, roomName: "Room", title: "Switch source", switching: true,
        onStart: op => { void op(); }, onStartExternal: () => {}, onWatch: () => {}, onClose,
      })));
      await renderPicker(share);
      // Opens on the active source's tab ("display") and marks only Display A.
      const displayTab = buttons().find(b => b.getAttribute("data-source-tab") === "display")!;
      expect(displayTab.getAttribute("aria-selected")).toBe("true");
      const cardA = findCard(nativeCaptureTargetKey(displayA));
      const cardB = findCard(nativeCaptureTargetKey(displayB));
      expect(cardA.hasAttribute("data-current-source")).toBe(true);
      expect(cardA.getAttribute("aria-current")).toBe("true");
      expect(cardA.textContent).toContain(t("en", "channel.roomParticipants.sharing"));
      expect(cardB.hasAttribute("data-current-source")).toBe(false);
      expect(cardB.hasAttribute("aria-current")).toBe(false);
      expect(cardB.textContent).not.toContain(t("en", "channel.roomParticipants.sharing"));
      expect(cardA.getAttribute("aria-pressed")).toBe("false");
      expect(isDisabled(switchButton())).toBe(true);

      // Clicking the active source stages it, shows Sharing · <title>, blocks Switch / double-click / Enter.
      await act(() => dispatch("click", cardA));
      expect(cardA.getAttribute("aria-pressed")).toBe("true");
      expect(statusText()).toBe(`${t("en", "channel.roomParticipants.sharing")} · Primary Display`);
      expect(isDisabled(switchButton())).toBe(true);
      await act(() => dispatch("dblclick" as Parameters<typeof dispatch>[0], cardA));
      await act(() => dispatch("keydown", cardA, "Enter"));
      expect(startNativeScreen).not.toHaveBeenCalled();

      // Cancelling via close button leaves incumbent untouched without calling onNative.
      const closeBtn = buttons().find(b => (b.getAttribute("class") ?? "").includes("lr-source-picker-close"))!;
      await act(() => dispatch("click", closeBtn));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(startNativeScreen).not.toHaveBeenCalled();

      // Changing a capture option (audio) on the active source re-enables Switch and sends updated options.
      const audioSwitch = buttons().find(b => b.getAttribute("role") === "switch" && b.getAttribute("aria-label")?.startsWith(t("en", "host.sourcePicker.shareComputerSound")))!;
      expect(audioSwitch).toBeDefined();
      await act(() => dispatch("click", audioSwitch));
      expect(isDisabled(switchButton())).toBe(false);
      await act(() => dispatch("click", switchButton()));
      expect(startNativeScreen).toHaveBeenCalledTimes(1);
      expect(startNativeScreen).toHaveBeenLastCalledWith("room", { kind: "screen", id: sharing.id }, expect.objectContaining({
        target: displayA, audio: false,
      }));

      // Toggling audio back disables Switch for Display A again; selecting Display B enables it.
      await act(() => dispatch("click", audioSwitch));
      expect(isDisabled(switchButton())).toBe(true);
      await act(() => dispatch("click", cardB));
      expect(isDisabled(switchButton())).toBe(false);
      await act(() => dispatch("click", switchButton()));
      expect(startNativeScreen).toHaveBeenCalledTimes(2);
      expect(startNativeScreen).toHaveBeenLastCalledWith("room", { kind: "screen", id: sharing.id }, expect.objectContaining({
        target: displayB, audio: true,
      }));

      // A failed probe supersedes even an unsupported codec. Reappearing IDs require a new choice.
      await renderPicker({ ...share, sources: { ...sources, sources: [], codecs: [], windowsCaptureUnavailable: true } });
      expect(container.textContent).toContain(t("en", "host.sourcePicker.windowsRetry"));
      expect(isDisabled(switchButton())).toBe(true);
      await renderPicker(share);
      expect(findCard(nativeCaptureTargetKey(displayB)).getAttribute("aria-pressed")).toBe("false");
      expect(isDisabled(switchButton())).toBe(true);
      expect(startNativeScreen).toHaveBeenCalledTimes(2);
    } finally {
      await act(() => root.unmount());
      if (prevDefaultView) Object.defineProperty(document, "defaultView", prevDefaultView);
      else Reflect.deleteProperty(document, "defaultView");
      vi.unstubAllGlobals();
    }
  });

  it("cancelling an in-flight same-source replacement preserves the incumbent native share", async () => {
    const cancelCapture = vi.fn(async () => {});
    const app = { screens: new Set(["screen-1"]), hasCapture: () => true, externalInput: () => undefined, cancelCapture } as unknown as ChannelApp;
    const stage = new Stage("room", vi.fn(), {
      app: () => app, media: {} as never, ownedScreen: () => undefined, request: vi.fn(), remember: vi.fn(), retire: vi.fn(),
    });
    const shareTarget = { kind: "add" as const, id: "screen-1" };
    const screenTarget = { kind: "screen" as const, id: "screen-1" };
    const defaults = { profile: QUALITY_PROFILES["720p30"], codecMode: "auto" as const, encodingExecution: "auto" as const };
    const displayA: Extract<NativeCaptureTarget, { kind: "display" }> = { kind: "display", sourceId: "disp-1", title: "Primary Display" };
    const incumbent = { target: displayA, audio: true, showCaptureBorder: false, showCursor: true };

    const initial = stage.selectScreen(shareTarget, defaults, "native");
    stage.reserveNativeSound(initial.selection, incumbent);
    stage.commitNativeScreen(initial, incumbent, "h264");
    stage.finishSelection(initial.selection);

    // Begin same-source replacement with updated options (audio off), then cancel before commit.
    const replacement = stage.selectScreen(screenTarget, defaults, "native");
    stage.reserveNativeSound(replacement.selection, { ...incumbent, audio: false });
    await stage.cancelScreenSelection(screenTarget);

    expect(replacement.selection.controller.signal.aborted).toBe(true);
    expect(cancelCapture).toHaveBeenCalledWith("screen-1");
    expect(stage.screens.get("screen-1")?.native).toEqual(incumbent);
    expect(stage.sourceSelection(screenTarget)).toBeUndefined();
  });

  it("marks active camera without pre-staging it and marks active browser screen share while keeping it clickable", async () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    const { root, container, dispatch } = mountReactDOM();
    const prevDefaultView = Object.getOwnPropertyDescriptor(document, "defaultView");
    Object.defineProperty(document, "defaultView", {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        getComputedStyle: () => ({ getPropertyValue: () => "0ms" }),
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
        cancelAnimationFrame: () => {},
        HTMLIFrameElement: class {},
        ResizeObserver: class { observe() {} disconnect() {} },
        visualViewport: null,
      }),
    });
    const createElementSpy = vi.mocked(document.createElement);
    const createElementOrig = createElementSpy.getMockImplementation()!;
    createElementSpy.mockImplementation((name: string) => {
      const el = createElementOrig(name);
      return Object.assign(el, {
        scrollTo() {},
        getClientRects: () => [],
        getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
        querySelector: () => null,
        querySelectorAll: () => [],
      });
    });
    const onCamera = vi.fn();
    const onBrowser = vi.fn();
    const buttons = () => Array.from(container.getElementsByTagName("button"));
    const isDisabled = (el: Element) => el.hasAttribute("disabled") || Boolean((el as unknown as { disabled?: boolean }).disabled);
    try {
      await act(async () => {
        root.render(sourcePicker({
          nativeSources: { kind: "browser" }, switching: true, initialTab: "camera", initialCamera: "cam-1",
          loadCameras: async (_signal, publish) => {
            publish([
              { id: "cam-1", label: "Built-in Camera", preview: null },
              { id: "cam-2", label: "USB Camera", preview: null },
            ]);
          },
          onBrowser, onCamera,
        }));
        await Promise.resolve();
      });
      const cam1 = buttons().find(b => b.getAttribute("data-camera-source") === "cam-1")!;
      const cam2 = buttons().find(b => b.getAttribute("data-camera-source") === "cam-2")!;
      const switchBtn = () => buttons().find(b => b.getAttribute("aria-label") === t("en", "host.sourcePicker.switch"))!;
      expect(cam1.hasAttribute("data-current-source")).toBe(true);
      expect(cam1.getAttribute("aria-current")).toBe("true");
      expect(cam1.textContent).toContain(t("en", "channel.roomParticipants.sharing"));
      expect(cam1.getAttribute("aria-pressed")).toBe("false");
      expect(cam2.hasAttribute("data-current-source")).toBe(false);
      expect(cam2.hasAttribute("aria-current")).toBe(false);
      expect(cam2.textContent).not.toContain(t("en", "channel.roomParticipants.sharing"));
      expect(isDisabled(switchBtn())).toBe(true);

      await act(() => dispatch("click", cam1));
      expect(isDisabled(switchBtn())).toBe(true);
      await act(() => dispatch("dblclick" as Parameters<typeof dispatch>[0], cam1));
      expect(onCamera).not.toHaveBeenCalled();

      await act(() => dispatch("click", cam2));
      expect(isDisabled(switchBtn())).toBe(false);
      await act(() => dispatch("click", switchBtn()));
      expect(onCamera).toHaveBeenCalledWith("cam-2");

      // Active browser screen capture shows Sharing badge and remains clickable.
      await act(() => root.render(sourcePicker({
        nativeSources: { kind: "browser" }, switching: true, initialTab: "browser", currentBrowser: true,
        onBrowser, onCamera,
      })));
      const browserBtn = buttons().find(b => b.getAttribute("aria-label") === t("en", "host.sourcePicker.browser"))!;
      expect(browserBtn.hasAttribute("data-current-source")).toBe(true);
      expect(browserBtn.getAttribute("aria-current")).toBe("true");
      expect(browserBtn.textContent).toContain(t("en", "channel.roomParticipants.sharing"));
      expect(isDisabled(browserBtn)).toBe(false);
      await act(() => dispatch("click", browserBtn));
      expect(onBrowser).toHaveBeenCalledTimes(1);
    } finally {
      await act(() => root.unmount());
      if (prevDefaultView) Object.defineProperty(document, "defaultView", prevDefaultView);
      else Reflect.deleteProperty(document, "defaultView");
      vi.unstubAllGlobals();
    }
  });
});

it("does not request a thumbnail from an intersection queued before the source picker closed", async () => {
  const { NativeSourceCard } = await import("../src/client/components/living/NativeSourceList");
  const { root } = mountReactDOM();
  const queued: (() => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    readonly callback: () => void;
    constructor(notify: (entries: Array<{ isIntersecting: boolean }>) => void) {
      this.callback = () => notify([{ isIntersecting: true }]);
    }
    observe() { queued.push(this.callback); }
    // Removing the observer does not revoke entries already queued for delivery.
    disconnect() {}
  });
  const onPreview = vi.fn(async () => null);
  try {
    await act(() => root.render(createElement(NativeSourceCard, {
      target: target("Fixture", "11"), disabled: false, selected: false, onPreview, onSelect() {},
    })));
    expect(queued.length).toBeGreaterThan(0);
    await act(() => root.render(null));
    for (const deliver of queued) deliver();
    expect(onPreview).not.toHaveBeenCalled();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
