import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { githubSlug } from "../scripts/markdown-slug.mjs";
import { pages } from "../site/docs/pages.mjs";
import { sectionAnchors } from "../site/docs/section-anchors.mjs";
import { diagnoseChannelFact, diagnosisGuide, diagnosisGuideLabel, guideSections, type ChannelHelpTopic } from "../src/client/ui/diagnosis";
import { channelErrorCopy, channelErrorPresentation, watchTimeoutError } from "../src/client/ui/error-presentation";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { ChannelSettingsError } from "../src/client/channel/components/ChannelSettingsDialog";
import { ChannelVideo } from "../src/client/channel/components/ChannelMedia";
import { ChannelPersonalSettings } from "../src/client/channel/components/ChannelPersonalSettings";
import { ChannelStage, type ChannelStageProps } from "../src/client/channel/components/ChannelStage";
import { SiteConnectionHelp } from "../src/client/channel/components/ChannelSiteEntry";
import { ChannelVoiceRooms } from "../src/client/channel/components/ChannelVoiceRooms";
import { ChannelConnectionReport } from "../src/client/channel/components/ChannelConnections";
import { CameraSources } from "../src/client/components/living/CameraSources";
import { LauncherTemporaryAddress } from "../src/client/components/living/LauncherForm";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import type { ChannelSnapshot } from "../src/client/channel/protocol";
import { roomOpenFailure, type ChannelController } from "../src/client/channel/types";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

describe("diagnosis using the current operation", () => {
  it.each([
    [["credential", "unauthorized", "join_required", "CredentialDenied"], "channel.error.identityUnverified"],
    [["watch_path_unavailable", "room_path_unavailable", "room_delivery_unavailable", "room_control_busy",
      "peer_data_unavailable", "data_channel_unavailable", "data_channel_busy"], "channel.error.roomCommunicationFailed", true],
    [["request_timeout", "request_timeout_camera_unavailable"], "channel.error.requestTimeout", true],
    [["capture_unavailable", "camera_unavailable", "microphone_unavailable", "source_audio_unavailable",
      "NotFoundError", "NotReadableError", "CAMERA_UNAVAILABLE_OFFLINE"], "channel.error.deviceUnavailable"],
    [["disconnect", "disconnected", "closed", "offline", "TransportClosed"], "channel.error.disconnected", true],
    [["browser_update_required"], "channel.error.browserUpdateRequired"],
    [["page_update_required"], "channel.error.pageUpdateRequired"],
    [["unknown_code", "watch_source_changed_extra", "bad_room_not_found", "REQUEST_TIMEOUT", "constructor"], "channel.error.actionFailed"],
    [[null, ""], null, true],
  ] as const)("presents %j with %s and its matching help", (...[codes, message, help]) => {
    for (const code of codes) {
      expect(channelErrorPresentation(code, key => key), String(code)).toEqual({ message, connectionHelp: help === true });
      expect(diagnoseChannelFact({ area: "error", code }), String(code)).toBeNull();
    }
  });

  it("uses the caller's fallback only for a nonempty, unrecognized error", () => {
    expect(channelErrorPresentation("unknown_code", key => key, "host.sourcePicker.failed"))
      .toEqual({ message: "host.sourcePicker.failed", connectionHelp: false });
    expect(channelErrorPresentation("", key => key, "host.sourcePicker.failed")).toEqual({ message: null, connectionHelp: true });
    expect(diagnoseChannelFact({ area: "error", code: undefined })).toBeNull();
  });

  it.each([
    ["approval", { message: "client.connect.found", next: "client.connect.open", topic: "app" }],
    ["unavailable", { message: "client.connect.unavailable", topic: "appConnection" }],
    ["domain_update_required", { message: "channel.error.domainUpdateRequired", topic: "appVersion" }],
    ["app-update", { message: "client.connect.appUpdateRequired", topic: "appVersion" }],
    ["site-update", { message: "client.connect.siteUpdateRequired", topic: "appVersion" }],
    ["idle", null], ["waking", null], ["busy", null], ["approving", null], ["ready", null],
  ] as const)("diagnoses the App state %s", (state, diagnosis) => {
    expect(diagnoseChannelFact({ area: "app", state })).toEqual(diagnosis);
  });

  it.each([
    ["in_use", { message: "room.unopened.inUse", next: "room.unopened.closeOtherApp", topic: "manageRoom" }],
    ["ambiguous", { message: "room.unopened.ambiguous", next: "room.unopened.moveCopies", topic: "manageRoom" }],
    ["installation_mismatch", { message: "room.unopened.installationMismatch", next: "room.unopened.openOrRestore", topic: "manageRoom" }],
    ["unsupported_version", { message: "channel.error.unsupportedStorageVersion", topic: "storage" }],
    ["unreadable", { message: "room.unopened.unreadable", topic: "storage" }],
  ] as const)("diagnoses the room-open reason %s", (failure, diagnosis) => {
    expect(diagnoseChannelFact({ area: "roomOpen", failure })).toEqual(diagnosis);
  });

  it.each([[3, "screen.decodeFailed"], [4, "screen.unplayable"]] as const)("diagnoses screen playback error %s", (playbackError, message) => {
    expect(diagnoseChannelFact({ area: "screen", paused: false, playbackError }))
      .toEqual({ message, next: "screen.retryPicture", topic: "picture" });
  });

  it("distinguishes setting a password, requesting admission, and contention during a backup", () => {
    const message = (code: string) => channelErrorPresentation(code, key => key).message;
    expect(message("invalid_room_password")).toBe("channel.error.invalidRoomPassword");
    expect(message("password_failed")).toBe("channel.error.setRoomPasswordFailed");
    expect(message("room_access_required")).toBe("channel.error.roomAccessDenied");
    expect(message("rate_limited")).toBe("remote.reason.retry");
    expect(message("storage_busy")).toBe("channel.error.busy");
    expect(message("unknown_outcome")).toBe("channel.error.unknownOutcome");
    expect(message("room_storage_in_use")).toBe("channel.error.roomHostConflict");
  });

  it("explains when an operation requires peer transport", () => {
    expect(channelErrorPresentation("peer_transport_unavailable", key => key)).toEqual({
      message: "channel.error.peerTransportUnavailable", connectionHelp: false,
    });
  });
  it.each([
    ["app-update", "client.connect.appUpdateRequired"],
    ["site-update", "client.connect.siteUpdateRequired"],
    ["domain_update_required", "channel.error.domainUpdateRequired"],
  ] as const)("shows which side to update for the source picker's %s error", (code, key) => {
    expect(channelErrorPresentation(code, value => value, "host.sourcePicker.failed").message).toBe(key);
  });

  it("offers the local approval page when discovery succeeds, and asserts denied access only on an explicit refusal", () => {
    expect(diagnoseChannelFact({ area: "app", state: "approval" })).toMatchObject({ message: "client.connect.found", next: "client.connect.open" });
    expect(diagnoseChannelFact({ area: "app", state: "approving" })).toBeNull();
    expect(channelErrorPresentation("site_not_approved", key => key).message).toBe("client.sites.notAllowed");
    expect(diagnoseChannelFact({ area: "app", state: "unavailable" })).toMatchObject({ message: "client.connect.unavailable", topic: "appConnection" });
    expect(diagnoseChannelFact({ area: "app", state: "app-update" })).toMatchObject({ message: "client.connect.appUpdateRequired", topic: "appVersion" });
  });

  it("keeps admission and the selected picture's retry separate", () => {
    expect(diagnoseChannelFact({ area: "error", code: "room_access_required" })?.topic).toBe("room");
    expect(diagnoseChannelFact({ area: "error", code: "ice_failed" })).toBeNull();
    expect(diagnoseChannelFact({ area: "screen", paused: false, deliveryFailed: true })?.message).toBe("diagnosis.noPicture");
    expect(diagnoseChannelFact({ area: "screen", paused: true, deliveryFailed: true })).toBeNull();
    expect(diagnoseChannelFact({ area: "screen", paused: false, deliveryFailed: false })).toBeNull();
  });

  it("explains that watching continues while awaiting a picture without offering a retry, and lets failures and pause take precedence", () => {
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: true }))
      .toEqual({ message: "diagnosis.waitingForPicture", topic: "picture" });
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: true, deliveryFailed: true }))
      .toMatchObject({ message: "diagnosis.noPicture", next: "screen.retryPicture" });
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: true, playbackError: 3 })?.message).toBe("screen.decodeFailed");
    expect(diagnoseChannelFact({ area: "screen", paused: true, waitingForInput: true })).toBeNull();
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: false })).toBeNull();
  });

  it("keeps source permissions, failed reads and incompatible storage tied to their own operations", () => {
    expect(diagnoseChannelFact({ area: "error", code: "watch_media_access_denied" })?.message).toBe("watch.mediaAccessDenied");
    expect(diagnoseChannelFact({ area: "error", code: "watch_media_timeout" })).toMatchObject({ message: "watch.forward.readTimeout", topic: "webpage" });
    expect(diagnoseChannelFact({ area: "error", code: "capture_targets_failed" })?.topic).toBe("capture");
    expect(diagnoseChannelFact({ area: "error", code: "unsupported_storage_version" })?.topic).toBe("storage");
    expect(diagnoseChannelFact({ area: "error", code: "unsupported_backup_version" })).toBeNull();
  });

  it("names why a room this device holds could not open, from what the Browser store reports", () => {
    expect(roomOpenFailure(new Error("unsupported_storage_version"))).toBe("unsupported_version");
    for (const error of [new Error("invalid_room_policy"), new Error("owner_mismatch"), new Error("storage_failed"),
      new DOMException("Unreadable", "UnknownError"), "invalid_request"]) expect(roomOpenFailure(error)).toBe("unreadable");
    expect(diagnoseChannelFact({ area: "roomOpen", failure: "unsupported_version" }))
      .toEqual({ message: "channel.error.unsupportedStorageVersion", topic: "storage" });
    expect(diagnoseChannelFact({ area: "roomOpen", failure: "unreadable" })).toEqual({ message: "room.unopened.unreadable", topic: "storage" });
  });

  it("aligns every diagnosis topic with site/docs/section-anchors.mjs, real headings in both EN/ZH guides, and bilingual guide labels", () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const headingAnchors = (source: string, anchors: ReadonlyMap<string, string>) => {
      let fence: string | null = null;
      const counts = new Map<string, number>();
      const resolved = new Set<string>();
      for (const line of readFileSync(resolve(repoRoot, source), "utf8").split(/\r?\n/u)) {
        const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1] ?? null;
        if (fence) {
          if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
          continue;
        }
        if (marker) { fence = marker; continue; }
        const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line)?.[2];
        if (!heading) continue;
        const base = githubSlug(heading);
        if (!base) continue;
        const count = counts.get(base) ?? 0;
        counts.set(base, count + 1);
        const slug = count === 0 ? base : `${base}-${count}`;
        const id = anchors.get(slug);
        if (id) resolved.add(id);
      }
      return resolved;
    };
    const cache = new Map<string, Set<string>>();
    for (const [topic, [page, anchor]] of Object.entries(guideSections) as [ChannelHelpTopic, readonly [string, string]][]) {
      const entries = sectionAnchors[`${page}.md` as keyof typeof sectionAnchors];
      expect(entries, `${topic}: page ${page}.md`).toBeDefined();
      if (anchor) {
        expect(entries.some(([id]) => id === anchor), `${topic}: ${page}.md#${anchor}`).toBe(true);
        for (const docPath of [`${page}.md`, `zh/${page}.md`]) {
          const docPage = pages.find(candidate => candidate.path === docPath);
          expect(docPage, `${topic}: published page ${docPath}`).toBeDefined();
          let resolved = cache.get(docPath);
          if (!resolved) {
            resolved = headingAnchors(docPage!.source, docPage!.anchors);
            cache.set(docPath, resolved);
          }
          expect(resolved.has(anchor), `${topic}: missing real heading for #${anchor} in ${docPage!.source}`).toBe(true);
        }
      }
      const labelKey = diagnosisGuideLabel(topic);
      expect(t("zh", labelKey).trim(), `zh ${topic}`).not.toBe("");
      expect(t("en", labelKey).trim(), `en ${topic}`).not.toBe("");
      for (const lang of ["zh", "zh-Hant", "en", "ja", "ko"]) {
        const prefix = lang === "zh" || lang === "zh-Hant" ? "zh/" : "";
        expect(diagnosisGuide(topic, lang)).toBe(`https://piik.tv/docs/${prefix}${page}.html${anchor && `#${anchor}`}`);
      }
    }
  });

  it.each([
    [["voice_microphone_secure_context_required"], "voice.error.microphoneUnavailable", "permissions"],
    [["voice_microphone_permission_denied", "microphone_authorization_cancelled"], "voice.error.microphoneDenied", "permissions"],
    [["permission", "denied", "NotAllowedError", "permission_denied_request_timeout"], "channel.error.deviceAccessDenied", "permissions"],
    [["capture_failed"], "channel.error.captureFailed", "shareStart"],
    [["capture_audio_failed"], "channel.error.captureAudioFailed", "noSound"],
    [["capture_codec_unsupported"], "channel.error.captureCodecUnsupported", "shareStart"],
    [["video_codec_unsupported"], "channel.error.videoCodecUnsupported", "shareStart"],
    [["unsupported_encoding_execution", "capture_encoding_unsupported"], "channel.error.captureEncodingUnsupported", "shareStart"],
    [["peer_transport_unavailable"], "channel.error.peerTransportUnavailable", "webrtcBlocked"],
    [["file_transfer_interrupted"], "channel.attachment.transferInterrupted", "attachment"],
    [["file_storage_full"], "channel.attachment.storageFull", "attachment"],
    [["room_host_conflict", "room_storage_in_use"], "channel.error.roomHostConflict", "manageRoom"],
  ] as const)("maps %j to %s with diagnosis topic %s", (codes, message, topic) => {
    for (const code of codes) {
      expect(channelErrorPresentation(code, key => key)).toEqual({ message, connectionHelp: false });
      expect(diagnoseChannelFact({ area: "error", code })).toEqual({ message, topic });
    }
  });

  it("keeps permission errors tied to their producer on an insecure page", () => {
    vi.stubGlobal("window", { isSecureContext: false });
    try {
      expect(channelErrorCopy("microphone_authorization_cancelled")?.diagnosis).toEqual({
        message: "voice.error.microphoneDenied", topic: "permissions",
      });
      expect(channelErrorCopy("NotAllowedError")?.diagnosis).toEqual({
        message: "channel.error.deviceAccessDenied", topic: "permissions",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders a quiet contextual docs link inside ChannelSettingsError when diagnosis is present", () => {
    setCopy({ lang: "en" });
    const withHelp = renderToStaticMarkup(createElement(ChannelSettingsError, { error: "capture_failed" }));
    expect(withHelp).toContain('role="alert"');
    expect(withHelp).toContain('href="https://piik.tv/docs/troubleshooting.html#sharing-does-not-start-after-source-selection"');
    expect(withHelp).toContain(t("en", "diagnosis.guide.shareStart"));

    const optedOut = renderToStaticMarkup(createElement(ChannelSettingsError, { error: "capture_failed", showHelp: false }));
    expect(optedOut).not.toContain("<a ");
  });

  it("keeps the official connection guide available even when the current site is unreachable", async () => {
    setCopy({ lang: "zh" });
    vi.stubGlobal("location", new URL("https://site.invalid/"));
    const fetchSpy = vi.fn().mockRejectedValue(new Error("unreachable"));
    vi.stubGlobal("fetch", fetchSpy);
    const { root, container } = mountReactDOM();
    try {
      await act(async () => {
        root.render(createElement(SiteConnectionHelp, { checkSite: true, defaultOpen: true }));
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
      const text = container.textContent ?? "";
      const tempIdx = text.indexOf(t("zh", "channel.siteEntry.temporaryLinkAdvice"));
      const adminIdx = text.indexOf(t("zh", "channel.siteEntry.siteUnconfirmed"));
      expect(tempIdx).toBeGreaterThanOrEqual(0);
      expect(adminIdx).toBeGreaterThan(tempIdx);
      const deadLinks = Array.from(container.getElementsByTagName("a")).map(node => node.getAttribute("href"));
      expect(deadLinks).toEqual(["https://piik.tv/docs/zh/troubleshooting.html#the-page-opens-but-the-site-will-not-connect"]);

      fetchSpy.mockResolvedValueOnce(new Response("piik-channel", { status: 200 }));
      await act(async () => {
        root.render(createElement(SiteConnectionHelp, { key: "responding", checkSite: true, defaultOpen: true }));
      });
      expect(container.textContent).toContain(t("zh", "channel.siteEntry.siteResponded"));
      const liveLinks = Array.from(container.getElementsByTagName("a")).map(node => node.getAttribute("href"));
      expect(liveLinks).toContain("https://piik.tv/docs/zh/troubleshooting.html#the-page-opens-but-the-site-will-not-connect");

      const staticHelp = renderToStaticMarkup(createElement(SiteConnectionHelp, { checkSite: false, defaultOpen: true }));
      expect(staticHelp).toContain('href="https://piik.tv/docs/zh/troubleshooting.html#the-page-opens-but-the-site-will-not-connect"');
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("renders a calm outbound limitation notice in ChannelConnectionReport for native cpu/bandwidth stats only", () => {
    setCopy({ lang: "en" });
    const { state, roomId, sessionId, topology, metrics } = channelConnectionPreview("both");
    const limited = metrics.map(sample => sample.direction === "send" && sample.media === "video"
      ? { ...sample, metrics: { ...sample.metrics, qualityLimitationReason: "bandwidth" } }
      : sample);
    const html = renderToStaticMarkup(createElement(ChannelConnectionReport, {
      state, roomId, sessionId, topology, metrics: limited,
    }));
    expect(html).toContain(t("en", "connection.qualityLimitedBandwidth"));
    expect(html).toContain('href="https://piik.tv/docs/troubleshooting.html#picture-blurs-stutters-or-stops"');

    const clear = metrics.map(sample => ({ ...sample, metrics: { ...sample.metrics, qualityLimitationReason: "none" } }));
    const clearHtml = renderToStaticMarkup(createElement(ChannelConnectionReport, {
      state, roomId, sessionId, topology, metrics: clear,
    }));
    expect(clearHtml).not.toContain(t("en", "connection.qualityLimitedBandwidth"));
    expect(clearHtml).not.toContain(t("en", "connection.qualityLimitedCpu"));
  });

  it("shows 3-layer progressive disclosure in PictureDeliveryHelp when UDP preparation is unsuccessful", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const page = container.ownerDocument!;
    const observer = class { observe() {} disconnect() {} };
    const view = Object.assign(new EventTarget(), {
      innerWidth: 1024, innerHeight: 768, HTMLIFrameElement: class {}, performance,
      ResizeObserver: observer, IntersectionObserver: observer,
      getComputedStyle: () => ({ getPropertyValue: () => "0px", paddingTop: "0px", paddingBottom: "0px", gap: "0px", rowGap: "0px", columnGap: "0px", maxHeight: "none", flexGrow: "0" }),
      requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn(),
    });
    Object.assign(page, { body: container, defaultView: view, timeline: { currentTime: 0 }, querySelectorAll: () => [] });
    Object.assign(page.documentElement!, { dataset: {} });
    vi.stubGlobal("window", Object.assign(view, { document: page }));
    vi.stubGlobal("getComputedStyle", view.getComputedStyle);
    vi.stubGlobal("MutationObserver", observer);
    vi.stubGlobal("ResizeObserver", observer);
    const create = vi.mocked(page.createElement).getMockImplementation()!;
    vi.mocked(page.createElement).mockImplementation(tag => {
      const node = create(tag);
      Object.assign(node, { children: [], querySelectorAll: () => [], getAnimations: () => [], getBoundingClientRect: () => ({ width: 800, height: 450, left: 0, top: 0, right: 800, bottom: 450 }) });
      if (tag === "dialog") {
        const dialog = node as unknown as HTMLDialogElement;
        Object.assign(node, { open: false, showModal() { dialog.open = true; }, close() { dialog.open = false; } });
      }
      return node;
    });
    const createNS = vi.mocked(page.createElementNS).getMockImplementation()!;
    vi.mocked(page.createElementNS).mockImplementation((ns, tag) => Object.assign(createNS(ns, tag), { getAnimations: () => [] }));
    const onRetry = vi.fn(), onOpenRoomRelaySettings = vi.fn(), onOpenConnections = vi.fn();
    try {
      await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
        createElement(ChannelStage, {
          companion: "none",
          theaterMode: [false, vi.fn()],
          focusedId: null,
          canSubscribe: true,
          onOpenConnections,
          selectedRoomId: "room",
          sources: [{
            kind: "screen", id: "pic", roomId: "room", userId: "friend", name: "Friend", roomName: "Room",
            source: { kind: "screen", name: null }, title: null, owned: false, localSource: false,
            subscribed: true, paused: false, audience: [], roomAdmitted: true, deliveryFailed: true,
            stage: { step: "connecting", udpPreparation: "unsuccessful" },
            onOpenRoomRelaySettings,
          }],
          onFocus() {}, onWatch() {}, onUnwatch() {}, onRetryPicture: onRetry, async onPause() {}, onStop() {},
          onPlaybackSettings() {}, onInputPolicy: async () => {}, onInputDecide: async () => {},
          onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
        }))));
      const helpTrigger = Array.from(container.getElementsByTagName("button"))
        .find(btn => btn.getAttribute("aria-label") === t("en", "screen.troubleConnecting"))!;
      expect(helpTrigger).toBeDefined();
      expect(helpTrigger.textContent).toContain(t("en", "screen.troubleConnecting"));

      await act(() => dispatch("click", helpTrigger));
      const dialog = container.getElementsByTagName("dialog")[0];
      expect(dialog).toBeDefined();
      const text = dialog.textContent ?? "";
      expect(text).toContain(t("en", "diagnosis.udpBlocked"));
      expect(text).toContain(t("en", "screen.retryPicture"));
      expect(text).toContain(t("en", "diagnosis.enableForwarding"));
      expect(text).toContain(t("en", "host.details"));
      expect(text).toContain(t("en", "diagnosis.roomAdmitted"));
      expect(text.split(t("en", "connection.udpUnsuccessful"))).toHaveLength(2);
      const links = Array.from(dialog.getElementsByTagName("a")).map(node => node.getAttribute("href"));
      expect(links).toContain("https://piik.tv/docs/network.html#campus-networks-and-strict-nat");
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("offers retry and contextual docs links on CameraSources and LauncherTemporaryAddress failures", () => {
    setCopy({ lang: "en" });
    const cameraHtml = renderToStaticMarkup(createElement(CameraSources, {
      sources: [], busy: false, error: "host.camera.denied", selected: "", disabled: false,
      onSelect: () => {}, onCommit: () => {}, onRefresh: () => {},
    }));
    expect(cameraHtml).toContain(t("en", "common.retry"));
    expect(cameraHtml).toContain('href="https://piik.tv/docs/troubleshooting.html#microphone-or-remote-controls-are-unavailable"');

    const unreachableHtml = renderToStaticMarkup(createElement(LauncherTemporaryAddress, {
      address: { state: "published", origin: "https://example.trycloudflare.com", reachable: false },
    }));
    expect(unreachableHtml).toContain('href="https://piik.tv/docs/troubleshooting.html#public-address-will-not-open-or-shows-1033"');

    const unavailableHtml = renderToStaticMarkup(createElement(LauncherTemporaryAddress, {
      address: { state: "unavailable", reason: "tunnel-exited", status: 1 },
    }));
    expect(unavailableHtml).toContain('href="https://piik.tv/docs/troubleshooting.html#public-address-will-not-open-or-shows-1033"');
  });

  it("surfaces PictureDeliveryHelp after LONG_WAIT_MS on connecting/connected waits and renders waitActions without WaitingGame", () => {
    setCopy({ lang: "en" });
    expect(diagnoseChannelFact({ area: "screen", paused: false, slowWait: true }))
      .toEqual({ message: "diagnosis.waitingForPicture", next: "screen.retryPicture", topic: "picture" });
    expect(diagnoseChannelFact({ area: "screen", paused: true, slowWait: true })).toBeNull();

    const baseSource = {
      kind: "screen" as const, id: "pic", roomId: "room", userId: "friend", name: "Friend", roomName: "Room",
      source: { kind: "screen" as const, name: null }, title: null, owned: false, localSource: false,
      subscribed: true, paused: false, audience: [], roomAdmitted: true,
    };
    const stageProps: Omit<ChannelStageProps, "sources"> = {
      companion: "none", theaterMode: [false, vi.fn()], focusedId: null, canSubscribe: true,
      onFocus() {}, onWatch() {}, onUnwatch() {}, onRetryPicture: vi.fn(), async onPause() {}, onStop() {},
      onPlaybackSettings() {}, onInputPolicy: async () => {}, onInputDecide: async () => {},
      onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
    };
    const fresh = renderToStaticMarkup(createElement(ChannelStage, {
      ...stageProps, sources: [{ ...baseSource, stage: { step: "connecting", since: performance.now() } }],
    }));
    // Before the long wait the help only holds its place: hidden and inert, so its arrival moves nothing.
    expect(fresh).toMatch(/<span class="c3-wait-help" data-later="true" inert="">(?:(?!<\/span>).)*aria-label="No video\?"/s);

    for (const step of ["connecting", "connected"] as const) {
      const slow = renderToStaticMarkup(createElement(ChannelStage, {
        ...stageProps, sources: [{ ...baseSource, stage: { step, since: performance.now() - LONG_WAIT_MS } }],
      }));
      expect(slow).toContain('aria-label="No video?"');
      expect(slow).not.toContain("data-later");
      expect(slow).toContain(t("en", "screen.troubleConnecting"));
    }

    const stream = { id: "s1", getAudioTracks: () => [] } as unknown as MediaStream;
    const withFailure = renderToStaticMarkup(createElement(ChannelVideo, {
      stream, owned: false, localSource: false, label: "Screen", waitingGame: false, failure: "capture_failed",
      waitActions: createElement("div", { className: "c3-monitor-wait-actions" }, "wait-actions-marker"),
      theaterMode: false, onToggleTheater: vi.fn(), onPlaybackSettings: vi.fn(),
    }));
    expect(withFailure).toContain("wait-actions-marker");
  });

  it("shows quiet noSound and pictureQuality help links inside viewer PlaybackSettings popover", async () => {
    setCopy({ lang: "en" });
    const renderPopover = async (hasAudioTrack: boolean) => {
      const { root, container } = mountReactDOM();
      const page = container.ownerDocument!;
      const observer = class { observe() {} disconnect() {} };
      const view = Object.assign(new EventTarget(), {
        innerWidth: 1024, innerHeight: 768, HTMLIFrameElement: class {}, performance,
        ResizeObserver: observer, IntersectionObserver: observer,
        getComputedStyle: () => ({ getPropertyValue: () => "0px", paddingTop: "0px", paddingBottom: "0px", gap: "0px", rowGap: "0px", columnGap: "0px", maxHeight: "none", flexGrow: "0" }),
        requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn(),
      });
      Object.assign(page, { body: container, defaultView: view, querySelectorAll: () => [] });
      Object.assign(page.documentElement!, { dataset: {} });
      vi.stubGlobal("window", Object.assign(view, { document: page }));
      vi.stubGlobal("document", page);
      vi.stubGlobal("getComputedStyle", view.getComputedStyle);
      vi.stubGlobal("ResizeObserver", observer);
      const create = vi.mocked(page.createElement).getMockImplementation()!;
      vi.mocked(page.createElement).mockImplementation(tag => {
        const node = create(tag);
        Object.assign(node, {
          children: [], querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 800, height: 450, left: 0, top: 0, right: 800, bottom: 450 }),
          ...(tag === "video" ? { play: () => Promise.resolve(), pause() {}, dataset: {}, requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {} } : {}),
        });
        return node;
      });
      const stream = {
        id: hasAudioTrack ? "with-audio" : "no-audio",
        getAudioTracks: () => hasAudioTrack ? [{ readyState: "live" }] : [],
        addEventListener() {}, removeEventListener() {},
      } as unknown as MediaStream;
      try {
        await act(() => root.render(createElement(ChannelVideo, {
          stream, owned: false, localSource: false, label: "Screen",
          theaterMode: false, onToggleTheater: vi.fn(), onPlaybackSettings: vi.fn(),
        })));
        const panel = Array.from(container.getElementsByTagName("div"))
          .find(node => node.getAttribute("popover") === "auto" && node.getElementsByTagName("h3")[0]?.textContent === t("en", "playback.more"))!;
        expect(panel).toBeDefined();
        const toggleListener = vi.mocked(panel.addEventListener).mock.calls.find(([name, , capture]) => name === "toggle" && !capture)?.[1]
          ?? vi.mocked(container.addEventListener).mock.calls.find(([name, , capture]) => name === "toggle" && !capture)?.[1];
        expect(toggleListener).toBeDefined();
        await act(() => (toggleListener as (event: object) => void)({ type: "toggle", target: panel, currentTarget: panel, newState: "open" }));
        return {
          text: panel.textContent ?? "",
          links: Array.from(panel.getElementsByTagName("a")).map(node => node.getAttribute("href")),
        };
      } finally {
        await act(() => root.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    };

    const silent = await renderPopover(false);
    expect(silent.text).toContain(t("en", "playback.noAudio"));
    expect(silent.links).toContain("https://piik.tv/docs/troubleshooting.html#picture-but-no-source-sound");
    expect(silent.links).toContain("https://piik.tv/docs/troubleshooting.html#picture-blurs-stutters-or-stops");

    const audible = await renderPopover(true);
    expect(audible.text).not.toContain(t("en", "playback.noAudio"));
    expect(audible.links).toContain("https://piik.tv/docs/troubleshooting.html#picture-but-no-source-sound");
    expect(audible.links).toContain("https://piik.tv/docs/troubleshooting.html#picture-blurs-stutters-or-stops");
  });

  it("keeps explicit voice.play caption in rail density and exposes voiceAudio help in Audio & voice settings", async () => {
    setCopy({ lang: "zh" });
    const state = {
      channel: { id: "ch", rooms: [{ id: "r1", name: "Room 1" }] },
      users: [],
      voice: [
        { roomId: "r1", sessionId: "me", muted: false, deafened: false },
        { roomId: "r1", sessionId: "friend", muted: false, deafened: false },
      ],
      publications: [{ id: "v1", kind: "voice", roomId: "r1", sessionId: "friend", userId: "u2", paused: false }],
      subscriptions: ["v1"],
    } as unknown as ChannelSnapshot;
    const channel = {
      sessionId: "me", state, connection: "connected",
      listeningVolume: 1, setListeningVolume: vi.fn(),
      voiceBusy: () => false,
      voiceInput: { deviceId: "", volume: 1, voiceProcessing: true, strongerSuppression: false },
      voiceTransmission: { mode: "open", activationThreshold: -45 },
      microphones: vi.fn(), configureVoiceInput: vi.fn(), setMicrophoneMode: vi.fn(),
      setInputVolume: vi.fn(), setActivationThreshold: vi.fn(), microphoneLevel: () => undefined,
      feedbackSound: { enabled: false, volume: 1, custom: {} },
      setFeedbackSoundsEnabled: vi.fn(), setFeedbackSoundsVolume: vi.fn(),
      setCustomFeedbackSound: vi.fn(), resetCustomFeedbackSound: vi.fn(), previewFeedbackSound: vi.fn(),
      receiveStage: () => undefined, voiceActivity: () => new Map(), leaveVoice: vi.fn(),
      voiceToggle: vi.fn(),
    } as unknown as ChannelController;
    const shortcuts = {
      bindings: { microphone: null, listening: null, talk: null }, mac: false,
      save: vi.fn(), reset: vi.fn(), recording: null, setRecording: vi.fn(),
      background: { available: false, enabled: false, enable: vi.fn(), pending: false, error: null, recordReady: true, report: null },
    } as unknown as Parameters<typeof ChannelPersonalSettings>[0]["shortcuts"];
    const renderingBySpeaker = new Map([["friend", { retry: vi.fn() }]]);

    const railHtml = renderToStaticMarkup(createElement(ChannelVoiceRooms, {
      channel, state, joined: state.voice, browsingRoomId: "r1", onBrowse: vi.fn(),
      renderingBySpeaker, shortcuts, density: "rail", directRoomId: "r1",
    }));
    expect(railHtml).toContain("c3-voice-play");
    expect(railHtml).toContain(`<span class="lr-cap">${t("zh", "voice.play")}</span>`);

    const { root, container } = mountReactDOM();
    const page = container.ownerDocument!;
    const view = Object.assign(new EventTarget(), {
      innerWidth: 1024, innerHeight: 768, HTMLIFrameElement: class {}, performance,
      requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn(),
    });
    Object.assign(page, { body: container, defaultView: view, querySelector: () => null, querySelectorAll: () => [] });
    Object.assign(page.documentElement!, { dataset: {} });
    vi.stubGlobal("window", Object.assign(view, { document: page }));
    vi.stubGlobal("document", page);
    const create = vi.mocked(page.createElement).getMockImplementation()!;
    vi.mocked(page.createElement).mockImplementation(tag => {
      const node = create(tag);
      Object.assign(node, { children: [], querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600 }) });
      if (tag === "dialog") {
        const dialog = node as unknown as HTMLDialogElement;
        Object.assign(node, { open: false, showModal() { dialog.open = true; }, close() { dialog.open = false; } });
      }
      return node;
    });
    try {
      await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
        createElement(ChannelPersonalSettings, {
          channel, layout: "full", onLayout: vi.fn(), shortcuts,
          entry: { section: "audio", trigger: {} as HTMLButtonElement }, onClose: vi.fn(),
        }))));
      const links = Array.from(container.getElementsByTagName("a")).map(node => node.getAttribute("href"));
      expect(links).toContain("https://piik.tv/docs/zh/troubleshooting.html#cannot-hear-someone-speaking");
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("names the watch action and where to verify on watch-start timeouts across all 5 locales without breaking rule precedence", () => {
    expect(channelErrorPresentation(watchTimeoutError("request_timeout"), key => key)).toEqual({
      message: "channel.error.watchRequestTimeout", connectionHelp: true,
    });
    expect(channelErrorPresentation(watchTimeoutError("request_timeout_detail"), key => key)).toEqual({
      message: "channel.error.watchRequestTimeout", connectionHelp: true,
    });
    expect(channelErrorPresentation(watchTimeoutError("permission_denied_request_timeout"), key => key)).toEqual({
      message: "channel.error.deviceAccessDenied", connectionHelp: false,
    });
    expect(channelErrorPresentation(watchTimeoutError("room_unavailable"), key => key)).toEqual({
      message: "channel.error.roomUnavailable", connectionHelp: false,
    });
    for (const lang of ["zh", "zh-Hant", "en", "ja", "ko"] as const) {
      const watchMsg = t(lang, "channel.error.watchRequestTimeout");
      expect(watchMsg, lang).not.toBe(t(lang, "channel.error.requestTimeout"));
      expect(watchMsg, lang).toContain(t(lang, "connection.short"));
    }

    setCopy({ lang: "zh" });
    const baseStageProps: Omit<ChannelStageProps, "sources"> = {
      companion: "none", theaterMode: [false, vi.fn()], focusedId: null, canSubscribe: true,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputDecide: vi.fn(),
      onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
    };
    const offeredTimeout = renderToStaticMarkup(createElement(ChannelStage, {
      ...baseStageProps,
      sources: [{
        kind: "screen", id: "pub-1", userId: "u2", name: "Bo", source: { kind: "screen", name: "Desktop" },
        title: "Desktop", roomName: "Friday", audience: [], owned: false, localSource: false,
        subscribed: false, paused: false, pictureFailure: "request_timeout",
      }],
    }));
    expect(offeredTimeout).toContain(t("zh", "channel.error.watchRequestTimeout"));
    expect(offeredTimeout).not.toContain(t("zh", "channel.error.requestTimeout"));

    const activeTimeout = renderToStaticMarkup(createElement(ChannelStage, {
      ...baseStageProps,
      sources: [{
        kind: "screen", id: "pub-1", userId: "u2", name: "Bo", source: { kind: "screen", name: "Desktop" },
        title: "Desktop", roomName: "Friday", audience: [], owned: false, localSource: false,
        subscribed: true, paused: false, pictureFailure: "request_timeout",
      }],
    }));
    expect(activeTimeout).toContain(t("zh", "channel.error.requestTimeout"));
    expect(activeTimeout).not.toContain(t("zh", "channel.error.watchRequestTimeout"));
  });
});
