import { receivePreparationLabel } from "../src/client/channel/presentation";
import { act, createElement, createRef, useContext, useState } from "react";
import { MemberCardActions } from "../src/client/channel/components/MemberCard";
import { RoomAccessRevocation } from "../src/client/channel/components/RoomAccessRevocation";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersonalDock } from "../src/client/pages/room-workspace/PersonalDock";
import { ShareTools } from "../src/client/channel/components/ChannelShareControl";
import { ShareRow } from "../src/client/channel/components/ShareRow";
import { ShareSettingsCard } from "../src/client/channel/components/ShareSettingsCard";
import { shareEncoding } from "../src/client/channel/components/ShareSettings";
import { WatchPlaybackSettings } from "../src/client/channel/components/ChannelWatchVideo";
import { ScreenStageCaption } from "../src/client/channel/components/ChannelMedia";
import { ChannelStage, type ChannelStageProps } from "../src/client/channel/components/ChannelStage";
import { ChannelPersonalSettings } from "../src/client/channel/components/ChannelPersonalSettings";
import { ChannelVoiceRooms } from "../src/client/channel/components/ChannelVoiceRooms";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import { ChannelRoomPage, prepareChannelTools } from "../src/client/pages/ChannelPage";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import type { ChannelController } from "../src/client/channel/types";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { say } from "../src/client/ui/copy";
import type { useVoiceShortcuts } from "../src/client/channel/use-voice-shortcuts";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/components/living/Header", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/components/living/Header")>(),
  HeaderControls: ({ appControl }: { appControl?: React.ReactNode }) => appControl ?? null,
}));
vi.mock("../src/client/pages/room-workspace/MovingContent", () => ({ MovingContent: () => null }));
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({
  ChannelRoomTool: ({ voice }: { voice: React.ReactNode }) => voice,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function baseChannel() {
  const { state, sessionId } = channelConnectionPreview("both");
  const channel = {
    state, sessionId, self: state.users.find(u => u.id === "self-user")!, connection: "connected",
    pending: new Set<string>(), profiles: new Map(), streams: new Map(),
    ownedScreens: new Set(["screen-self"]), screenInputs: new Map(), watchPlayers: new Map(),
    nativeCaptureRequest: () => undefined, nativeCaptureSelection: () => undefined,
    externalInput: () => undefined, browserCapturePreparation: () => undefined,
    sourceSelectionCommitting: () => false, soundCarrier: () => undefined,
    screenCodec: () => undefined, screenQuality: () => undefined,
    screenEncodingExecution: () => undefined, screenEncodingExecutionEditable: () => false,
    videoCodecMode: "auto", quality: { resolution: { width: 1920, height: 1080 }, maxFramerate: 30, maxBitrate: 4_000_000, maxAudioBitrate: 128_000, degradationPreference: "balanced" },
    encodingExecution: "auto", appConnected: false, sourceAudio: () => undefined, sourceMicrophone: () => undefined,
    nativeSources: vi.fn(), sourceMicrophones: vi.fn(), startNativeScreen: vi.fn(),
    updateProfile: vi.fn(), cancelScreenSelection: vi.fn(), setScreenTitle: vi.fn(),
    setScreenDirectLimit: vi.fn(), setScreenQuality: vi.fn(), setQuality: vi.fn(),
    setScreenCodec: vi.fn(), setVideoCodecMode: vi.fn(), setScreenEncodingExecution: vi.fn(),
    setEncodingExecution: vi.fn(), setSourceAudio: vi.fn(), setSourceMicrophone: vi.fn(),
    startExternalScreen: vi.fn(), cancelExternalScreen: vi.fn(),
    voiceInput: { deviceId: "", volume: 1, processing: "standard" },
    voiceTransmission: { mode: "open", activationThreshold: -45 },
    voiceBusy: () => false, listeningVolume: 1, setListeningVolume: vi.fn(),
    setInputVolume: vi.fn(), setMicrophoneMode: vi.fn(), setActivationThreshold: vi.fn(),
    microphones: async () => [], configureVoiceInput: vi.fn(), microphoneLevel: () => undefined,
    feedbackSound: { enabled: false, volume: 0.7, clips: {} },
    setFeedbackSound: vi.fn(), setFeedbackClip: vi.fn(), previewFeedbackSound: vi.fn(),
    setVoiceMuted: vi.fn(), setVoiceDeafened: vi.fn(), leaveVoice: vi.fn(),
  } as unknown as ChannelController;
  return channel;
}

// The page keeps the panel it loaded, so a test can only watch one that stands in from the start.
vi.mock("../src/client/channel/components/ChannelConnections", async original => {
  const module = await original<typeof import("../src/client/channel/components/ChannelConnections")>();
  return { ...module, ChannelConnections: vi.fn(module.ChannelConnections) };
});

describe("Option A UI polish", () => {
  it("labels the PersonalDock settings button in expanded mode and folds it into the face in rail mode", () => {
    const channel = baseChannel();
    const expanded = renderToStaticMarkup(createElement(PersonalDock, {
      channel, identityKey: "me", rail: false, askName: false, bar: false,
      identityOnly: false, voiceDock: null,
      onPersonalSettings: () => {},
    }));
    expect(expanded).toContain("c3-personal-settings-btn");
    expect(expanded).toContain(say("personal.settings.short"));
    expect(expanded).toContain("M9.76 5.79 10.04 3.22");
    expect(expanded.indexOf("c3-living-actions")).toBeLessThan(expanded.indexOf("c3-identity"));

    const rail = renderToStaticMarkup(createElement(PersonalDock, {
      channel, identityKey: "me", rail: true, askName: false, bar: false,
      identityOnly: false, voiceDock: null,
      onPersonalSettings: () => {},
    }));
    expect(rail.match(/<button/g)).toHaveLength(1);
    expect(rail).toMatch(new RegExp(`c3-profile-pawn"[^>]* aria-label="${say("personal.settings")}"`));
    expect(rail).not.toContain("M9.76 5.79 10.04 3.22");

    const bottomBar = renderToStaticMarkup(createElement(PersonalDock, {
      channel, identityKey: "me", rail: false, askName: false, bar: true,
      identityOnly: false, voiceDock: null,
      onPersonalSettings: () => {},
    }));
    expect(bottomBar.indexOf("c3-identity")).toBeLessThan(bottomBar.indexOf("c3-living-actions"));
  });

  it("renders a compact live share row without duplicated switch-source or settings buttons", () => {
    const html = renderToStaticMarkup(createElement(ShareRow, {
      channel: baseChannel(), roomId: "room", target: { kind: "screen", id: "screen-self" }, title: "My screen",
      onFocus: () => {}, stop: { run: async () => {}, busy: false },
    }));
    const actions = html.slice(html.indexOf("c3-share-actions"), html.indexOf("</span></span></span></span>"));
    expect(html).toContain("data-compact-live-row=\"true\"");
    expect(html).toContain("c3-share-live-dot");
    expect(html).toContain("c3-share-row-focus");
    expect(actions).not.toContain(say("host.switchSource"));
    expect(actions).not.toContain(say("screen.namedShareSettings", { title: "My screen" }));
    expect(actions).toContain(say("screen.stopSharing", { title: "My screen" }));
    expect(actions.match(/data-moves-away=""/g)).toHaveLength(1);
  });

  it("keeps a share's source on its picture, and its sound and microphone in its settings card", () => {
    const sound = { hasAudio: true, audible: true, available: true, level: 1, muted: false, busy: false, canMute: true };
    const microphone = { available: true, enabled: true, canDisable: true, volume: 1 };
    const button = (html: string, name: string) => html.match(new RegExp(`<button\\b[^>]*aria-label="${name}"[^>]*>`))?.[0];
    const share = (pending: boolean, current = sound) => {
      const channel = Object.assign(baseChannel(), { remoteControls: new Map(), sourceAudio: () => current, sourceMicrophone: () => microphone });
      const sharing = channel.state!.publications.find(item => item.id === "screen-self")! as never;
      const sources = { kind: "browser" as const };
      return { channel, roomId: "room", target: { kind: "screen" as const, id: "screen-self" }, sharing, sources, disabled: false,
        pending: { source: pending, busy: pending, quality: false, microphone: false, encoding: false }, refreshSources() {},
        encoding: shareEncoding(channel, sharing, sources), soundCarrier: () => undefined, run() {}, clearError() {} };
    };
    const tools = (current = sound) => renderToStaticMarkup(createElement(ShareTools, { channel: share(false, current).channel, roomId: "room", disabled: false,
      target: { kind: "screen", id: "screen-self" }, title: "My screen", onWatch() {}, action: { run() {}, clearError() {} } }));
    const picture = tools();
    // Changing the source, the settings and stopping stand on the picture; only Stop keeps its word.
    expect(button(picture, say("screen.switchNamedSource", { title: "My screen" }))).toBeDefined();
    expect(picture).not.toContain(`class="lr-cap">${say("screen.shareSettings")}</span>`);
    expect(button(picture, say("screen.sharedSound"))).toBeUndefined();
    // The caption's one mark says that the microphone is on, or before that why nobody hears the share.
    const marks = (html: string) => (["playback.noAudio", "screen.soundOff", "screen.microphoneOn"] as const).filter(name => button(html, say(name)));
    expect(marks(picture)).toEqual(["screen.microphoneOn"]);
    expect(marks(tools({ ...sound, muted: true, audible: false }))).toEqual(["screen.soundOff"]);
    expect(marks(tools({ ...sound, hasAudio: false, audible: false }))).toEqual(["playback.noAudio"]);
    const card = (pending: boolean, current?: typeof sound) => renderToStaticMarkup(createElement(ShareSettingsCard, { share: share(pending, current),
      id: "card", anchor: createRef<HTMLElement>(), panel: createRef<HTMLDivElement>(), open: true, onOpenChange() {},
      label: "My screen", source: null, tab: { selected: "picture", onSelect() {} } }));
    // While the source changes, sound and microphone can still be turned off, but not on.
    expect(button(card(true), say("screen.sharedSound"))).not.toContain("disabled");
    expect(button(card(true), say("host.commentary.device"))).not.toContain("disabled");
    expect(button(card(true, { ...sound, muted: true, audible: false }), say("screen.sharedSound"))).toContain("disabled");
    expect(button(card(false, { ...sound, hasAudio: false, audible: false }), say("screen.sharedSound"))).toContain("disabled");
  });

  it("keeps connection details in settings and uses signal bars across voice, screen and menu entries", async () => {
    const barsMarker = 'x="3" y="14" width="5" height="7"';
    const channel = baseChannel();
    const watchHtml = renderToStaticMarkup(createElement(WatchPlaybackSettings, {
      originalPage: false, audioAvailable: true, onOpenConnections: () => {},
    }));
    expect(watchHtml).toContain(say("host.details"));
    expect(watchHtml).toContain(barsMarker);
    expect(watchHtml).toContain("lr-signal-bars");

    const watchWithoutConnections = renderToStaticMarkup(createElement(WatchPlaybackSettings, {
      originalPage: false, audioAvailable: true,
    }));
    expect(watchWithoutConnections).not.toContain(say("host.details"));

    const shortcuts = {
      bindings: { microphone: null, listening: null, talk: null }, mac: false, talking: false,
      recording: null, setRecording: () => {}, save: () => {}, reset: () => {},
      background: { supported: false, enabled: false, pending: false, error: null },
    } as unknown as ReturnType<typeof useVoiceShortcuts>;
    const voiceRowsHtml = renderToStaticMarkup(createElement(ChannelVoiceRooms, {
      channel, state: channel.state!, joined: channel.state!.voice, pending: [],
      browsingRoomId: "room", renderingBySpeaker: new Map(), onBrowse: () => {}, onOpenConnections: () => {},
      shortcuts, density: "rows",
    }));
    expect(voiceRowsHtml).not.toContain("c3-connection-popover");
    // The name keeps a line of its own; the bars stand in the controls, directly before the microphone.
    const rowActionsStart = voiceRowsHtml.indexOf("c3-voice-room-actions");
    expect(voiceRowsHtml.indexOf("c3-voice-room-name")).toBeLessThan(rowActionsStart);
    const rowActions = voiceRowsHtml.slice(rowActionsStart);
    expect(rowActions).toContain(barsMarker);
    expect(rowActions).toContain('data-connection-state="normal"');
    expect(rowActions.indexOf("c3-voice-connection")).toBeLessThan(rowActions.indexOf("c3-voice-audio-controls"));

    const voiceBarHtml = renderToStaticMarkup(createElement(ChannelVoiceRooms, {
      channel, state: channel.state!, joined: channel.state!.voice, pending: [],
      browsingRoomId: "room", renderingBySpeaker: new Map(), onBrowse: () => {}, onOpenConnections: () => {},
      shortcuts, density: "bar", directRoomId: "room",
    }));
    const barActions = voiceBarHtml.slice(voiceBarHtml.indexOf("c3-voice-room-actions"));
    expect(barActions).toContain("c3-voice-connection");
    expect(barActions).toContain(barsMarker);
    expect(barActions).toContain('data-connection-state="normal"');
    expect(barActions.indexOf("c3-voice-connection")).toBeLessThan(barActions.indexOf("c3-voice-audio-controls"));

    const voiceJoiningHtml = renderToStaticMarkup(createElement(ChannelVoiceRooms, {
      channel, state: channel.state!, joined: [], pending: ["room"],
      browsingRoomId: "room", renderingBySpeaker: new Map(), onBrowse: () => {}, onOpenConnections: () => {},
      shortcuts, density: "rows",
    }));
    const joiningBtnHtml = voiceJoiningHtml.slice(voiceJoiningHtml.indexOf("c3-voice-connection"), voiceJoiningHtml.indexOf("</span>", voiceJoiningHtml.indexOf("c3-voice-connection")));
    expect(joiningBtnHtml).toContain(barsMarker);
    expect(joiningBtnHtml).toContain('data-connection-state="connecting"');
    expect(joiningBtnHtml).not.toContain("is-danger");

    // The bars speak of the voice: it can run on in a room that is offline.
    const unavailableState = structuredClone(channel.state!);
    unavailableState.channel.rooms[0]!.available = false;
    const voiceAway = (props: Partial<Parameters<typeof ChannelVoiceRooms>[0]>) => renderToStaticMarkup(createElement(ChannelVoiceRooms, {
      channel, state: unavailableState, joined: unavailableState.voice, pending: [],
      browsingRoomId: "room", renderingBySpeaker: new Map(), onBrowse: () => {}, onOpenConnections: () => {},
      shortcuts, density: "rows", ...props,
    }));
    expect(voiceAway({})).toContain('data-connection-state="normal"');
    const voiceWaiting = voiceAway({ channel: { ...channel, pendingVoiceReadmission: () => ["room"] }, joined: [], pending: ["room"] });
    expect(voiceWaiting).toContain('data-connection-state="recovering"');
    expect(voiceWaiting).toContain(say("screen.waitingForRoom"));
    expect(voiceWaiting).not.toContain(say("channel.voiceDock.voiceConnecting"));

    const voiceFailedHtml = voiceAway({ channel: { ...channel, roomOpenFailures: new Map([["room", "unreadable" as const]]) } });
    const failedBtnHtml = voiceFailedHtml.slice(voiceFailedHtml.indexOf("c3-voice-connection"), voiceFailedHtml.indexOf("</span>", voiceFailedHtml.indexOf("c3-voice-connection")));
    expect(failedBtnHtml).toContain(barsMarker);
    expect(failedBtnHtml).toContain('data-connection-state="failed"');
    expect(failedBtnHtml).not.toContain("is-danger");

    const screenStageProps: Omit<ChannelStageProps, "sources"> = {
      companion: "none",
      theaterId: null, onTheater: () => {},
      onPlaybackSettings: () => {},
      focusedId: null,
      canSubscribe: true,
      selectedRoomId: "room",
      onOpenConnections: () => {},
      onFocus: () => {}, onWatch: () => {}, onUnwatch: () => {},
      onPause: async () => {}, onStop: () => {},
      onInputPolicy: async () => {},
      onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
    };
    const renderScreen = (overrides: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(ChannelStage, {
      ...screenStageProps,
      sources: [{
        kind: "screen", id: "screen-host", roomId: "room", userId: "host-user", name: "Momo",
        source: { kind: "screen", name: "Game" }, title: "Game", roomName: "Living room",
        owned: false, localSource: false, subscribed: true, paused: false, audience: [], available: true,
        ...overrides,
      }],
    }));
    const normalScreen = renderScreen({ stage: { step: "ready" } });
    expect(normalScreen).toContain("c3-source-connection");
    expect(normalScreen).toContain(barsMarker);
    expect(normalScreen).toContain('data-connection-state="normal"');
    expect(normalScreen.indexOf("c3-monitor-source")).toBeLessThan(normalScreen.indexOf("c3-monitor-social"));
    expect(normalScreen.indexOf("c3-monitor-social")).toBeLessThan(normalScreen.indexOf("c3-source-connection"));
    const connectingScreen = renderScreen({ stage: { step: "connecting", since: 0 } });
    expect(connectingScreen).toContain(barsMarker);
    expect(connectingScreen).toContain('data-connection-state="connecting"');
    const recoveringScreen = renderScreen({ deliveryFailed: true, stage: { step: "connecting", since: 0 } });
    expect(recoveringScreen).toContain(barsMarker);
    expect(recoveringScreen).toContain('data-connection-state="recovering"');
    const failedScreen = renderScreen({ deliveryFailed: true, stage: { step: "routing", since: 0 } });
    const failedScreenConn = failedScreen.slice(failedScreen.indexOf("c3-source-connection"), failedScreen.indexOf("</span>", failedScreen.indexOf("c3-source-connection")));
    expect(failedScreenConn).toContain(barsMarker);
    expect(failedScreenConn).toContain('data-connection-state="failed"');
    expect(failedScreenConn).not.toContain("is-danger");

    const { root, container, dispatch } = mountReactDOM();
    const page = container.ownerDocument!;
    const view = Object.assign(new EventTarget(), {
      innerWidth: 1120,
      innerHeight: 760,
      HTMLIFrameElement: class {},
      HTMLSelectElement: class {},
      performance,
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
      ResizeObserver: class { observe() {} disconnect() {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      getComputedStyle: () => ({
        getPropertyValue: () => "",
        borderBlockEndWidth: "0px",
        borderInlineEndWidth: "0px",
        borderEndEndRadius: "0px",
      }),
    });
    Object.assign(page, {
      body: container,
      defaultView: view,
      hasFocus: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    Object.assign(page.documentElement!, { dataset: {} });
    vi.stubGlobal("window", Object.assign(view, { document: page }));
    vi.stubGlobal("document", page);
    vi.stubGlobal("history", { state: null, pushState: vi.fn(), replaceState: vi.fn(), back: vi.fn() });
    vi.stubGlobal("navigator", { mediaDevices: undefined });
    const create = vi.mocked(page.createElement).getMockImplementation()!;
    vi.mocked(page.createElement).mockImplementation(tag => {
      const node = create(tag);
      Object.assign(node, {
        children: [],
        scrollTop: 0,
        querySelector: (selector: string) => selector === "button" ? node.getElementsByTagName("button")[0] ?? null : null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ width: 320, height: 700, left: 800, top: 60, right: 1120, bottom: 760 }),
      });
      if (tag === "dialog") {
        const dialog = node as unknown as HTMLDialogElement;
        Object.assign(node, { open: false, showModal() { dialog.open = true; }, close() { dialog.open = false; } });
      }
      return node;
    });
    const onOpenVoiceConnections = vi.fn();
    try {
      await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
        createElement(ChannelPersonalSettings, {
          channel, layout: "full", onLayout: () => {}, shortcuts,
          entry: { section: "audio", trigger: {} as HTMLButtonElement }, onClose: () => {},
          onOpenVoiceConnections,
        }))));
      const dialog = container.getElementsByTagName("dialog")[0]!;
      expect(dialog.textContent).toContain(say("playback.connection"));
      expect(dialog.textContent).toContain(say("host.details"));
      const detailsButton = Array.from(dialog.getElementsByTagName("button"))
        .find(button => button.textContent?.includes(say("host.details")))!;
      expect(detailsButton).toBeDefined();
      expect(detailsButton.innerHTML ?? detailsButton.toString()).toContain(barsMarker);
      await act(() => dispatch("click", detailsButton));
      expect(onOpenVoiceConnections).toHaveBeenCalledTimes(1);

      const onOpenVoiceConnectionsBtn = vi.fn();
      await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
        createElement(ChannelVoiceRooms, {
          channel, state: channel.state!, joined: channel.state!.voice, pending: [],
          browsingRoomId: "room", renderingBySpeaker: new Map(), onBrowse: () => {},
          onOpenConnections: onOpenVoiceConnectionsBtn, shortcuts, density: "rows",
        }))));
      const voiceConnectionsBtn = Array.from(container.getElementsByTagName("button"))
        .find(button => button.getAttribute("class")?.includes("c3-connection-status-btn"))!;
      expect(voiceConnectionsBtn).toBeDefined();
      await act(() => dispatch("click", voiceConnectionsBtn));
      expect(onOpenVoiceConnectionsBtn).toHaveBeenCalledWith("room");
    } finally {
      await act(() => root.unmount());
    }
  });

  it.each(["voice", "room"])("targets the voice room or the browsed room from the %s entry", async entry => {
    vi.stubGlobal("location", new URL("https://room.test/?layout=full"));
    const { root, container, dispatch } = mountReactDOM();
    Object.assign(document, { body: container, hasFocus: () => false });
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    vi.mocked(document.createElement).mockImplementation(tag => {
      const node = create(tag);
      return Object.assign(node, {
        showPopover() {},
        hidePopover() {},
        append(...children: Node[]) { for (const child of children) node.appendChild(child); },
        remove() { node.parentNode?.removeChild(node); },
      });
    });
    Object.assign(window, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
    const connections = vi.mocked((await import("../src/client/channel/components/ChannelConnections")).ChannelConnections)
      .mockReturnValue(createElement("div"));
    await prepareChannelTools();
    const press = (label: string, place: Pick<Element, "getElementsByTagName"> = container) => act(() => {
      const button = Array.from(place.getElementsByTagName("button"))
        .find(item => item.getAttribute("aria-label") === label || item.textContent?.startsWith(label));
      expect(button, label).toBeDefined();
      dispatch("click", button);
    });
    try {
      await act(() => root.render(createElement(ChannelRoomPreview)));
      // Voice stays in Friday as the viewer browses the second room.
      const links = Array.from(container.getElementsByTagName("button"))
        .filter(item => item.getAttribute("class")?.includes("c3-room-link"));
      await act(() => dispatch("click", links[1]!));
      if (entry === "voice") {
        await press(say("personal.settings"));
        await press(say("personal.audio"));
        await press(say("host.details"), container.getElementsByTagName("dialog")[0]!);
      } else await press(say("host.details"));
      expect(connections.mock.lastCall?.[0]).toMatchObject(entry === "voice"
        ? { roomId: "friday", initialSelection: "voice" }
        : { roomId: "studio", initialSelection: "" });
      const panel = Array.from(container.getElementsByTagName("section"))
        .find(item => item.getAttribute("id") === "c3-connections-panel");
      expect(panel?.getAttribute("class")).toContain("lr-floating-panel");
      expect(Array.from(container.getElementsByTagName("dialog"))
        .some(item => item.getAttribute("aria-label") === say("host.details") || item.querySelector?.("h2")?.textContent === say("host.details"))).toBe(false);
    } finally { await act(() => root.unmount()); }
  });

  it("keeps #c3-rooms-trigger inside .c3-room-heading after .c3-site-identity and anchors #c3-companion-trigger in .c3-companion-bar", async () => {
    vi.stubGlobal("location", new URL("https://room.test/?screens=1&layout=full"));
    const html = renderToStaticMarkup(createElement(ChannelRoomPreview));
    const identityStart = html.indexOf("c3-site-identity");
    const headingStart = html.indexOf("c3-room-heading", identityStart);
    const globalStart = html.indexOf("c3-global-tools", headingStart);
    const companionBarStart = html.indexOf("c3-companion-bar", globalStart);
    const triggersStart = html.indexOf("c3-companion-triggers", companionBarStart);
    const identityEnd = html.indexOf("</header>", triggersStart);
    expect(identityStart).toBeGreaterThan(-1);
    expect(headingStart).toBeGreaterThan(identityStart);
    expect(globalStart).toBeGreaterThan(headingStart);
    expect(companionBarStart).toBeGreaterThan(globalStart);
    expect(triggersStart).toBeGreaterThan(companionBarStart);
    expect(identityEnd).toBeGreaterThan(triggersStart);
    const identitySection = html.slice(identityStart, headingStart);
    const headingSection = html.slice(headingStart, globalStart);
    const globalSection = html.slice(globalStart, companionBarStart);
    const companionBarSection = html.slice(companionBarStart, identityEnd);
    expect(html).not.toContain("c3-site-bar-start");
    expect(identitySection).toContain("c3-site-name");
    expect(identitySection).not.toContain('id="c3-rooms-trigger"');
    expect(headingSection).toContain('id="c3-rooms-trigger"');
    expect(globalSection).not.toContain('id="c3-companion-trigger"');
    expect(companionBarSection).toContain('id="c3-companion-trigger"');
    expect(companionBarSection).not.toContain('id="c3-rooms-trigger"');
    expect(html).not.toContain("c3-signal-badge");
    expect(html).not.toContain("c3-connection-popover");
    // Channel menu Connections entry uses plain monochrome signal bars (no state tier), and Preview options sit outside </header>.
    const connMenuLabel = html.indexOf(`<span class="lr-choice-menu-label">${say("host.details")}</span>`);
    expect(connMenuLabel).toBeGreaterThan(-1);
    const connMenuBtnStart = html.lastIndexOf("<button", connMenuLabel);
    const connMenuSlice = html.slice(connMenuBtnStart, connMenuLabel);
    expect(connMenuSlice).toContain('x="3" y="14" width="5" height="7"');
    expect(connMenuSlice).not.toContain("data-connection-state");
    const headerSlice = html.slice(html.indexOf("<header"), identityEnd);
    expect(headerSlice).not.toContain("c3-room-preview-options");
    expect(headerSlice).not.toContain("Preview options");
    expect(headerSlice).not.toContain("预览选项");
    const cornerStart = html.indexOf("c3-room-preview-corner");
    expect(cornerStart).toBeGreaterThan(identityEnd);
    expect(html.slice(cornerStart)).toContain("c3-room-preview-options");

    vi.stubGlobal("location", new URL("https://room.test/?screens=1&layout=minimal"));
    const minimalHtml = renderToStaticMarkup(createElement(ChannelRoomPreview));
    const minIdStart = minimalHtml.indexOf("c3-site-identity");
    const minHeadStart = minimalHtml.indexOf("c3-room-heading", minIdStart);
    const minGlobalStart = minimalHtml.indexOf("c3-global-tools", minHeadStart);
    const minId = minimalHtml.slice(minIdStart, minHeadStart);
    const minHead = minimalHtml.slice(minHeadStart, minGlobalStart);
    expect(minId).toContain("c3-site-name-action");
    expect(minId).not.toContain("c3-site-name\"");
    expect(minId).not.toContain('id="c3-rooms-trigger"');
    expect(minHead).toContain('id="c3-rooms-trigger"');
  });

  it("promotes companion tabs into .c3-companion-bar on wide desktop and keeps them in #c3-companion on integrated windows and phones", async () => {
    const setupDom = (width: number, height: number, nativeWindow?: string) => {
      const dom = mountReactDOM();
      Object.assign(document, { body: dom.container, hasFocus: () => false, querySelector: () => null, querySelectorAll: () => [] });
      Object.assign(document.documentElement!, {
        clientWidth: width,
        clientHeight: height,
        dataset: nativeWindow ? { piikNativeWindow: nativeWindow } : {},
      });
      const create = vi.mocked(document.createElement).getMockImplementation()!;
      vi.mocked(document.createElement).mockImplementation(tag => {
        const node = create(tag);
        return Object.assign(node, {
          showPopover() {},
          hidePopover() {},
          append(...children: Node[]) { for (const child of children) node.appendChild(child); },
          remove() { node.parentNode?.removeChild(node); },
        });
      });
      Object.assign(window, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
      vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
      return dom;
    };
    const findIn = (el: Element, id: string): Element | null => {
      if (el.getAttribute?.("id") === id) return el;
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 1) {
          const hit = findIn(child as Element, id);
          if (hit) return hit;
        }
      }
      return null;
    };
    const byClass = (root: Element, cls: string) =>
      Array.from(root.getElementsByTagName("*")).find(el => (el.getAttribute("class") ?? "").split(/\s+/).includes(cls));

    vi.stubGlobal("location", new URL("https://room.test/?layout=minimal"));

    // Wide desktop: tabs live in .c3-companion-bar (top bar), not duplicated inside #c3-companion; Escape closes companion.
    const desktop = setupDom(1280, 800);
    try {
      await act(() => desktop.root.render(createElement(ChannelRoomPreview)));
      const companionTrigger = findIn(desktop.container, "c3-companion-trigger")!;
      expect(companionTrigger.getAttribute("aria-label")).toContain(say("channel.previewPage.openChat"));
      await act(() => desktop.dispatch("click", companionTrigger));
      expect(companionTrigger.getAttribute("aria-label")).toBe(say("channel.previewPage.closeChat"));
      const companionBar = byClass(desktop.container, "c3-companion-bar")!;
      const aside = Array.from(desktop.container.getElementsByTagName("aside")).find(el => el.getAttribute("id") === "c3-companion")!;
      const shell = byClass(desktop.container, "c3-shell")!;
      expect(companionBar).toBeDefined();
      expect(aside).toBeDefined();
      expect(shell.getAttribute("data-companion")).toBe("chat");
      expect((aside as unknown as { hidden?: boolean }).hidden).toBeFalsy();
      const chatTab = findIn(companionBar, "c3-chat-tab")!;
      expect(chatTab).not.toBeNull();
      expect(findIn(companionBar, "c3-people-tab")).not.toBeNull();
      expect(findIn(aside, "c3-chat-tab")).toBeNull();
      expect(findIn(aside, "c3-people-tab")).toBeNull();
      await act(() => desktop.dispatch("keydown", chatTab, "Escape"));
      expect(shell.getAttribute("data-companion")).toBe("none");
      await act(() => desktop.dispatch("click", companionTrigger));
      await act(() => desktop.dispatch("click", findIn(companionBar, "c3-people-tab")!));
      expect(companionTrigger.getAttribute("aria-label")).toContain(say("channel.previewPage.closePeople"));
      await act(() => desktop.dispatch("click", companionTrigger));
      expect(companionTrigger.getAttribute("aria-label")).toContain(say("channel.previewPage.openPeople"));
      await act(() => desktop.dispatch("click", companionTrigger));
      expect(findIn(companionBar, "c3-people-tab")?.getAttribute("aria-selected")).toBe("true");
      // Another room keeps the panel as the person left it.
      const other = Array.from(findIn(desktop.container, "c3-room-list")!.getElementsByTagName("button"))
        .find(button => button.getAttribute("class")?.includes("c3-room-link") && !button.getAttribute("aria-current"))!;
      await act(() => desktop.dispatch("click", other));
      expect(other.getAttribute("aria-current")).toBe("page");
      expect(shell.getAttribute("data-companion")).toBe("people");
    } finally {
      await act(() => desktop.root.unmount());
    }

    // Windows integrated titlebar: tabs remain inside #c3-companion.
    const integrated = setupDom(1280, 800, "integrated");
    try {
      await act(() => integrated.root.render(createElement(ChannelRoomPreview)));
      const companionTrigger = findIn(integrated.container, "c3-companion-trigger")!;
      expect(byClass(integrated.container, "c3-companion-bar-slot")!.hasAttribute("hidden")).toBe(true);
      await act(() => integrated.dispatch("click", companionTrigger));
      const companionBar = byClass(integrated.container, "c3-companion-bar")!;
      const aside = Array.from(integrated.container.getElementsByTagName("aside")).find(el => el.getAttribute("id") === "c3-companion")!;
      expect(findIn(companionBar, "c3-chat-tab")).toBeNull();
      expect(findIn(companionBar, "c3-people-tab")).toBeNull();
      // The slot keeps its place while the tabs stand below it, so its width can bring them back.
      expect(byClass(companionBar, "c3-companion-bar-slot")!.hasAttribute("hidden")).toBe(false);
      expect(findIn(aside, "c3-chat-tab")).not.toBeNull();
      expect(findIn(aside, "c3-people-tab")).not.toBeNull();
    } finally {
      await act(() => integrated.root.unmount());
    }

    // Phone width: tabs stay inside #c3-companion when opened (no .c3-companion-bar-slot).
    const phone = setupDom(390, 844);
    try {
      await act(() => phone.root.render(createElement(ChannelRoomPreview)));
      const companionTrigger = findIn(phone.container, "c3-companion-trigger")!;
      await act(() => phone.dispatch("click", companionTrigger));
      const companionBar = byClass(phone.container, "c3-companion-bar")!;
      const aside = Array.from(phone.container.getElementsByTagName("aside")).find(el => el.getAttribute("id") === "c3-companion")!;
      expect(byClass(companionBar, "c3-companion-bar-slot")).toBeUndefined();
      expect(findIn(aside, "c3-chat-tab")).not.toBeNull();
      expect(findIn(aside, "c3-people-tab")).not.toBeNull();
      expect(companionTrigger.getAttribute("aria-label")).toBe(say("channel.previewPage.closeChat"));
      const rooms = findIn(phone.container, "c3-rooms-trigger")!;
      expect(rooms.getAttribute("aria-label")).toContain(say("channel.previewPage.openRoomList"));
      const heading = findIn(phone.container, "c3-room-list-heading")!;
      const focus = vi.spyOn(heading as HTMLElement, "focus");
      vi.spyOn(document, "querySelector").mockImplementation(selector => selector === "#c3-room-list-heading" ? heading : null);
      await act(() => phone.dispatch("click", rooms));
      const list = findIn(phone.container, "c3-room-list")!;
      expect(byClass(list, "c3-room-notices")).toBeDefined();
      expect(byClass(aside, "c3-room-notices")).toBeUndefined();
      expect(byClass(byClass(phone.container, "c3-main")!, "c3-room-notices")).toBeUndefined();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(rooms.getAttribute("aria-label")).toBe(say("channel.previewPage.closeRoomList"));
      const bar = byClass(phone.container, "c3-site-bar")!;
      expect(Array.from(bar.childNodes).indexOf(byClass(bar, "c3-room-heading")!)).toBe(0);
      expect(Array.from(bar.childNodes).indexOf(byClass(bar, "c3-site-identity")!)).toBe(1);
      expect(findIn(bar, "c3-companion-trigger")).toBe(companionTrigger);
      expect(companionTrigger.getAttribute("aria-expanded")).toBe("false");
      const focusTab = vi.fn();
      vi.mocked(document.querySelector).mockImplementation(selector => {
        if (selector !== "#c3-companion [aria-selected=true]") return null;
        const tab = findIn(aside, "c3-chat-tab");
        return tab?.getAttribute("aria-selected") === "true" ? Object.assign(tab, { focus: focusTab }) : null;
      });
      await act(() => phone.dispatch("click", companionTrigger));
      expect(rooms.getAttribute("aria-expanded")).toBe("false");
      expect(companionTrigger.getAttribute("aria-expanded")).toBe("true");
      expect(focusTab).toHaveBeenCalledWith({ preventScroll: true });
      const returnFocus = vi.spyOn(companionTrigger as HTMLElement, "focus");
      await act(() => phone.dispatch("click", companionTrigger));
      expect(companionTrigger.getAttribute("aria-expanded")).toBe("false");
      expect(returnFocus).toHaveBeenCalledWith({ preventScroll: true });
      expect(findIn(bar, "c3-rooms-trigger")).toBe(rooms);
    } finally {
      await act(() => phone.root.unmount());
    }
  });

  it("the ended share preview offers the other picture without watching it", () => {
    vi.stubGlobal("location", new URL("https://room.test/?picture=ended&screens=2&layout=full"));
    const html = renderToStaticMarkup(createElement(ChannelRoomPreview));
    expect(html).toContain('class="c3-tv-offers"');
    expect(html).toContain(say("screen.namedShareEnded", { name: "Bo", title: "A little place to stay" }));
    expect(html).toContain('class="c3-monitor-offer" data-source-id="sample-screen-1"');
    expect(html).not.toContain("<video");
  });

  it("keeps the channel name in the menu in both expanded and brief layouts", async () => {
    const byClass = (root: Element, cls: string) =>
      Array.from(root.getElementsByTagName("*")).find(el => (el.getAttribute("class") ?? "").split(/\s+/).includes(cls));
    const mountPreview = (url: string) => {
      const dom = mountReactDOM();
      Object.assign(document, { body: dom.container, hasFocus: () => false, querySelector: () => null, querySelectorAll: () => [] });
      Object.assign(document.documentElement!, { clientWidth: 1280, clientHeight: 800, dataset: {} });
      const create = vi.mocked(document.createElement).getMockImplementation()!;
      vi.mocked(document.createElement).mockImplementation(tag => {
        const node = create(tag);
        return Object.assign(node, {
          showPopover() {},
          hidePopover() {},
          append(...children: Node[]) { for (const child of children) node.appendChild(child); },
          remove() { node.parentNode?.removeChild(node); },
        });
      });
      Object.assign(window, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
      vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
      vi.stubGlobal("location", new URL(url));
      return dom;
    };

    const expanded = mountPreview("https://room.test/?layout=full");
    try {
      await act(() => expanded.root.render(createElement(ChannelRoomPreview)));
      const identity = byClass(expanded.container, "c3-site-identity")!;
      const menu = byClass(expanded.container, "c3-channel-menu")!;
      expect(byClass(identity, "c3-site-name")?.textContent).toContain("Friends");
      expect(byClass(menu, "c3-channel-menu-heading")?.textContent).toContain("Friends");
      expect(byClass(identity, "lr-comic-tip")!.getAttribute("class")).not.toContain("is-text");
    } finally {
      await act(() => expanded.root.unmount());
    }

    const minimal = mountPreview("https://room.test/?layout=minimal");
    try {
      await act(() => minimal.root.render(createElement(ChannelRoomPreview)));
      const identity = byClass(minimal.container, "c3-site-identity")!;
      const menu = byClass(minimal.container, "c3-channel-menu")!;
      expect(byClass(identity, "c3-site-name")).toBeUndefined();
      expect(byClass(identity, "c3-site-name-action")!.getAttribute("aria-label")).toBe(say("channel.siteSettings.menu", { name: "Friends" }));
      expect(byClass(menu, "c3-channel-menu-heading")?.textContent).toContain("Friends");
      expect(byClass(identity, "lr-comic-tip")!.getAttribute("class")).toContain("is-text");
    } finally {
      await act(() => minimal.root.unmount());
    }
  });

  function mountChannelPage() {
    vi.stubGlobal("location", new URL("https://room.test/"));
    vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
    const dom = mountReactDOM();
    Object.assign(window, {
      performance,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
      ResizeObserver: class { observe() {} disconnect() {} },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      getComputedStyle: () => ({ direction: "ltr", getPropertyValue: () => "" }),
    });
    Object.assign(document, {
      defaultView: window,
      body: dom.container,
      hasFocus: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      timeline: { currentTime: null },
      title: "",
    });
    Object.assign(document.documentElement!, { clientWidth: 1280, clientHeight: 800, dataset: {} });
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    vi.mocked(document.createElement).mockImplementation(tag => {
      const node = create(tag);
      return Object.assign(node, {
        showPopover() {},
        hidePopover() {},
        showModal() {}, close() {},
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }),
        append(...children: Node[]) { for (const child of children) node.appendChild(child); },
        remove() { node.parentNode?.removeChild(node); },
      });
    });
    const base = baseChannel();
    const loaded = {
      ...base,
      state: { ...base.state, channel: { ...base.state!.channel, can: ["create_room"] } },
      shareTargets: () => [],
      watchEmbedPreparation: () => undefined,
      setConversationPopout: vi.fn(),
      browse: vi.fn(),
      reopenRoom: async () => {},
      readByRoom: {},
      messagesByRoom: {},
      roomOpenFailures: new Map(),
      localScreens: new Set<string>(),
      inputChannels: new Map(),
      remoteControls: new Map(),
      hostingRestoreFailure: undefined,
      voiceMicrophonePending: () => false,
      toggleVoiceShortcut: vi.fn(),
      backgroundVoiceShortcuts: undefined,
      nativePreparation: [],
      pendingOwnedWatches: [],
      receiveStage: () => undefined,
      waitingWatchPages: new Map(),
      interactionsByRoom: new Map(),
      sourceReactions: new Map(),
      voicePlaybackByUser: new Map(),
      voicePlaybackObservation: () => undefined,
      talk: () => undefined,
      screenPreviewFailure: () => undefined,
      clearScreenPreviewFailure: vi.fn(),
      screenPlaybackError: () => undefined,
      sourceSound: () => undefined,
      setSourceSound: () => undefined,
      screenPresentation: () => undefined,
      screenUnwatchPending: () => false,
      nativeShares: [],
      historyByRoom: {},
      historyChangesByRoom: {},
      sendingByRoom: {},
      attachments: new Map(),
      roomInviteCodes: new Map(),
      pendingVoiceReadmission: null,
      reconnect: vi.fn(),
      canReplaceAttempt: () => true,
      clearError: vi.fn(),
      loadProfiles: vi.fn(async () => {}),
      queryProfiles: vi.fn(),
      markRead: vi.fn(),
      createRoom: vi.fn(),
      deleteRoom: vi.fn(),
      revokeRoomAccess: vi.fn(),
      stopScreen: vi.fn(),
      stopWatch: vi.fn(),
      watch: vi.fn(),
      unwatch: vi.fn(),
      retryPicture: vi.fn(),
      joinVoice: vi.fn(),
      joinWatch: vi.fn(),
      leaveWatch: vi.fn(),
      focusWatch: vi.fn(),
      resumeWatch: vi.fn(),
      setScreenPaused: vi.fn(),
      setWatchPlayback: vi.fn(),
      inputPolicy: vi.fn(),
      inputSimultaneous: vi.fn(),
      inputShortcut: vi.fn(),
    } as unknown as ChannelController;
    return { dom, loaded };
  }

  it.each(["same", "room", "session", "identity", "disconnected"])("keeps closed member card failures in the initiating session: %s", async mode => {
    const { dom, loaded } = mountChannelPage();
    const { state } = channelConnectionPreview("room");
    const room = state.channel.rooms[0]!;
    let reject!: (error: Error) => void;
    const revokeRoomAccess = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    vi.stubGlobal("ResizeObserver", window.ResizeObserver);
    const rooms = [room, { ...room, id: "second", name: "Lake" }];
    const channel = { ...loaded, ownedScreens: new Set<string>(), revokeRoomAccess, state: { ...state, channel: { ...state.channel, rooms } } };
    const card = createRef<HTMLDivElement>();
    function Card() {
      const { report } = useContext(MemberCardActions);
      const [closed, close] = useState(false);
      return closed ? null : createElement("div", { ref: card }, createElement(RoomAccessRevocation, {
        channel, room, userId: "friend-user", disabled: false, report, onLeave: () => close(true),
      }));
    }
    const render = (current: ChannelController, selected = room.id) => act(() => dom.root.render(createElement(ChannelRoomPage, {
      channel: current, selected, onSelect() {}, appControl: createElement(Card), layout: "full", onLayoutChange() {},
    })));
    const press = () => act(() => dom.dispatch("click", Array.from(card.current!.getElementsByTagName("button")).at(-1)));
    try {
      await render(channel);
      await press();
      await press();
      expect(revokeRoomAccess).toHaveBeenCalledExactlyOnceWith(room.id, "friend-user");
      expect(card.current).toBeNull();
      if (mode === "session") await render({ ...channel, sessionId: "new-session" });
      else if (mode === "identity") await render({ ...channel, self: { ...state.users.find(user => user.id === "host-user")!, avatar: null } });
      else if (mode === "disconnected") {
        await render({ ...channel, state: null, connection: "connecting", sessionId: null, self: null });
        await render({ ...channel, sessionId: "restored" });
      } else await render(channel, mode === "room" ? "second" : room.id);
      const target = room.name + " · ";
      expect(dom.container.textContent).not.toContain(target);
      await act(async () => reject(new Error("room_unavailable")));
      expect(dom.container.textContent?.includes(target)).toBe(mode === "same" || mode === "room");
    } finally {
      await act(() => dom.root.unmount());
    }
  });

  it("renders ChannelRoomPage from null state to loaded, and keeps an open creation dialog while a restore signs it in again", async () => {
    const { dom, loaded } = mountChannelPage();
    const loading = { ...loaded, state: null, connection: "connecting" } as unknown as ChannelController;
    const common = { selected: "", onSelect() {}, appControl: null, layout: "full" as const, onLayoutChange() {} };
    try {
      await act(() => dom.root.render(createElement(ChannelRoomPage, { ...common, channel: loading })));
      await act(() => dom.root.render(createElement(ChannelRoomPage, { ...common, channel: loaded })));
      expect(Array.from(dom.container.getElementsByTagName("*")).some(el => (el.getAttribute("class") ?? "").includes("c3-site-bar"))).toBe(true);
      const create = Array.from(dom.container.getElementsByTagName("button")).find(el => el.getAttribute("aria-label") === say("room.action.create"));
      await act(() => dom.dispatch("click", create));
      const dialog = () => Array.from(dom.container.getElementsByTagName("dialog"));
      const [opened] = dialog();
      expect(opened).toBeDefined();
      for (const channel of [loading, loaded]) {
        await act(() => dom.root.render(createElement(ChannelRoomPage, { ...common, channel })));
        expect(dialog()[0] === opened).toBe(true);
      }
    } finally {
      await act(() => dom.root.unmount());
    }
  });

  it("names only the adjacent peer when UDP connects", () => {
    const direct = { name: "Bo", sharer: true }, relay = { name: "Ada", sharer: false };
    for (const peer of [direct, relay, "site"] as const) {
      const name = peer === "site" ? say("room.unopened.siteServer") : peer.name;
      const html = renderToStaticMarkup(createElement(ScreenStageCaption, {
        stage: { step: "connected", peer, udpPreparation: "selected" },
      }));
      expect(html).toContain(`<small>${say("connection.udpSelectedPeer", { name })}</small>`);
    }
    expect(receivePreparationLabel(say, undefined, "selected")).toBeUndefined();
    expect(receivePreparationLabel(say, relay, "running")).toBe(say("connection.preparingUdp"));
    expect(receivePreparationLabel(say, "site", "prepared")).toBe(say("connection.udpPrepared"));
    expect(receivePreparationLabel(say, undefined, "unsuccessful")).toBe(say("connection.udpUnsuccessful"));
  });
});
