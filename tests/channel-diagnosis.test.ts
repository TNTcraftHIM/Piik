import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { diagnoseChannelFact } from "../src/client/ui/diagnosis";
import { channelErrorCopy, channelErrorPresentation, shareCodecAction, watchStartAction, messageReadAction, messageSendAction } from "../src/client/ui/error-presentation";
import { BRIEF_LOSS_MS, LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { ChannelSettingsError } from "../src/client/channel/components/ChannelSettingsDialog";
import { ChannelJoinVoice } from "../src/client/channel/components/ChannelJoinVoice";
import type { InputTransport } from "../src/client/remote-control/input-route";
import { liveSound } from "../src/client/media/live-sound";
import { setPictureAudio } from "../src/client/media/screen-audio";
import { ChannelVideo } from "../src/client/channel/components/ChannelMedia";
import { ChannelPersonalSettings } from "../src/client/channel/components/ChannelPersonalSettings";
import { ChannelStage, type ChannelStageProps, type ChannelStageSource } from "../src/client/channel/components/ChannelStage";
import { SiteConnectionHelp } from "../src/client/channel/components/ChannelSiteEntry";
import { ChannelConnectionReport } from "../src/client/channel/components/ChannelConnections";
import { DiagnosticScope } from "../src/client/components/living/ReportProblem";
import * as debug from "../src/client/lib/debug";
import { MetricCells } from "../src/client/components/living/Metrics";
import { EMPTY_METRICS } from "../src/client/types";
import { CameraSources } from "../src/client/components/living/CameraSources";
import { LauncherTemporaryAddress } from "../src/client/components/living/LauncherForm";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import type { ChannelSnapshot } from "../src/client/channel/protocol";
import { roomOpenFailure, type ChannelController } from "../src/client/channel/types";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

describe("diagnosis using the current operation", () => {
  it("keeps the requested manual format on start and change failures without guessing from other failures", async () => {
    for (const [action, mode, code, key, codec] of [
      ["start", "h265", "capture_codec_not_negotiated", "channel.error.codecStartFailed", "HEVC"],
      ["start", "h264", "video_codec_unsupported", "channel.error.codecStartFailed", "H.264"],
      ["change", "av1", "capture_codec_unsupported", "channel.error.codecChangeFailed", "AV1"],
      ["change", "av1", "capture_edit_no_frame", "channel.error.codecChangeFailed", "AV1"],
      ["change", "h265", "codec_trial_inconclusive", "channel.error.codecChangeFailed", "HEVC"],
    ] as const) {
      const failure = await shareCodecAction(mode, action, async () => { throw new Error(code); })().catch(error => error.message);
      for (const lang of ["en", "zh"] as const) {
        expect(channelErrorPresentation(failure, (k, vars) => t(lang, k, vars)).message).toBe(t(lang, key, { codec }));
      }
    }
    for (const [mode, code] of [["auto", "capture_codec_not_negotiated"], ["auto", "capture_edit_no_frame"], ["av1", "strict_encoding_unsupported"],
      ["av1", "capture_worker_executable_missing"], ["vp8", "unsupported_encoding_execution"], ["h264", "request_timeout"], ["h265", "capture_unavailable"]] as const) {
      const original = new Error(code);
      await expect(shareCodecAction(mode, "change", async () => { throw original; })()).rejects.toBe(original);
    }
  });

  it.each([
    [["credential", "unauthorized", "join_required", "CredentialDenied"], "channel.error.identityUnverified"],
    [["watch_path_unavailable", "peer_data_unavailable", "data_channel_unavailable", "data_channel_busy"], "channel.error.roomCommunicationFailed", true],
    [["request_timeout", "request_timeout_camera_unavailable"], "channel.error.requestTimeout", true],
    [["capture_unavailable", "camera_unavailable", "microphone_unavailable", "source_audio_unavailable",
      "NotFoundError", "NotReadableError", "CAMERA_UNAVAILABLE_OFFLINE"], "channel.error.deviceUnavailable"],
    [["disconnect", "disconnected", "closed", "offline", "TransportClosed"], "channel.error.disconnected", true],
    [["browser_update_required"], "channel.error.browserUpdateRequired"],
    [["page_update_required"], "channel.error.pageUpdateRequired"],
    [["expected_domain_backup"], "channel.error.expectedDomainBackup"],
    [["hosted_channel_requires_server"], "channel.error.hostedChannelRequiresServer"],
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
    ["app_channel_unreachable", { message: "client.connect.channelUnreachable", topic: "appConnection" }],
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
    expect(message("rate_limited")).toBe("common.retryLater");
    expect(message("storage_busy")).toBe("channel.error.busy");
    expect(message("unknown_outcome")).toBe("channel.error.unknownOutcome");
    expect(message("room_storage_in_use")).toBe("channel.error.roomHostConflict");
    expect(message("app_storage_full")).toBe("channel.error.appStorageFull");
    expect(message("domain_storage_full")).toBe("channel.error.domainStorageFull");
    expect(message("directory_storage_failed")).toBe("channel.error.directoryStorageFailed");
    expect(message("storage_failed")).toBe("channel.error.storageFailed");
    expect(message("host_media_unavailable")).toBe("channel.error.actionFailed");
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

  it.each([
    [["voice_microphone_secure_context_required"], "voice.error.microphoneUnavailable", "permissions"],
    [["voice_microphone_permission_denied", "microphone_authorization_cancelled"], "voice.error.microphoneDenied", "permissions"],
    [["microphone_not_found"], "voice.error.microphoneNotFound", "permissions"],
    [["permission", "denied", "NotAllowedError", "permission_denied_request_timeout"], "channel.error.deviceAccessDenied", "permissions"],
    [["capture_worker_executable_missing"], "channel.error.captureWorkerExecutableMissing", "capture"],
    [["capture_windows_unavailable"], "channel.error.captureWindowsUnavailable", "capture"],
    [["capture_failed"], "channel.error.captureFailed", "shareStart"],
    [["capture_encoder_configuration_failed"], "channel.error.captureEncoderConfigurationFailed", "shareStart"],
    [["capture_quality_rollback_failed"], "channel.error.captureRollbackFailed", "shareStart"],
    [["capture_edit_no_frame"], "channel.error.captureEditNotApplied", "shareStart"],
    [["capture_audio_failed"], "channel.error.captureAudioFailed", "noSound"],
    [["capture_codec_unsupported"], "channel.error.captureCodecUnsupported", "shareStart"],
    [["video_codec_unsupported"], "channel.error.videoCodecUnsupported", "shareStart"],
    [["unsupported_encoding_execution"], "channel.error.captureEncodingUnsupported", "shareStart"],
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

  it.each(["microphone_not_found", "voice_microphone_permission_denied", "microphone_unavailable"])("offers listening only after %s", error => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(ChannelJoinVoice, { disabled: false, busy: false, error, onJoin: () => {}, onJoinListenOnly: () => {}, onDismiss: () => {} }));
    expect(html).toContain(t("en", "voice.joinListenOnly"));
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

    const missing = renderToStaticMarkup(createElement(ChannelSettingsError, { error: "capture_worker_executable_missing" }));
    expect(missing).toContain(t("en", "channel.error.captureWorkerExecutableMissing"));
    expect(missing).not.toContain(t("en", "channel.error.captureFailed"));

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

  it.each([
    ["android", "https://192.168.1.2:8787", true],
    ["windows", "https://10.0.0.1", true],
    ["android", "https://172.31.0.1", true],
    ["windows", "https://100.64.0.1", true],
    ["android", "https://[fd12::1]", true],
    ["browser", "https://192.168.1.2", false],
    ["windows", "https://10.0.0.1.example.org", false],
    ["android", "https://172.32.0.1", false],
    ["windows", "https://127.0.0.1", false],
    ["android", "http://10.0.0.1", false],
  ] as const)("offers a launcher retry only for an unreachable LAN address in the App (%s %s)", async (app, address, expected) => {
    setCopy({ lang: "zh" });
    const navigate = vi.fn();
    const fetch = vi.fn().mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(new Response("piik-channel"));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("location", new URL(address));
    const { root, container } = mountReactDOM();
    Object.assign(window, { top: window, location: { assign: navigate },
      piikAndroidLauncher: app === "android" ? {} : undefined,
      piikReturnToLauncher: app === "windows", ipc: { postMessage: navigate } });
    try {
      const help = (key: string) => createElement(SiteConnectionHelp, { key, checkSite: true, defaultOpen: true });
      await act(async () => root.render(help("lost")));
      const hint = t("zh", "channel.siteEntry.lanReopen");
      expect(container.textContent?.includes(hint)).toBe(expected);
      expect(container.textContent).toContain(t("zh", "channel.siteEntry.siteUnconfirmed"));
      await act(async () => root.render(help("back")));
      expect(container.textContent).not.toContain(hint);
      expect(container.textContent).toContain(t("zh", "channel.siteEntry.siteResponded"));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(navigate).not.toHaveBeenCalled();
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("checks on demand and ignores a busy result from a closed check", async () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("location", new URL("https://site.invalid/"));
    const busy = () => new Response(null, { status: 503, headers: { "Piik-Tunnel-Status": "busy" } });
    let finish!: (response: Response) => void;
    const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(busy());
    vi.stubGlobal("fetch", fetch);
    const { root, container, dispatch } = mountReactDOM();
    try {
      await act(() => root.render(createElement(SiteConnectionHelp, { checkSite: true })));
      expect(fetch).not.toHaveBeenCalled();
      const details = container.getElementsByTagName("details")[0]!;
      const toggle = (open: boolean) => act(async () => dispatch("toggle", Object.assign(details, { open })));
      await toggle(true);
      await toggle(false);
      expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
      await toggle(true);
      await act(async () => finish(busy()));
      expect(container.textContent).toContain(t("en", "client.bookmarks.serviceUnavailable"));
      expect(container.textContent).not.toContain(t("en", "channel.siteEntry.temporaryLinkAdvice"));
      await toggle(false);
      await toggle(true);
      expect(container.textContent).toContain(t("en", "channel.siteEntry.tunnelBusy"));
      expect(container.textContent).not.toContain(t("en", "channel.siteEntry.temporaryLinkAdvice"));
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("shows uplink and encoder limits only in sending video details with reported values", () => {
    setCopy({ lang: "en" });
    const details = (direction: "send" | "receive", metrics: typeof EMPTY_METRICS) =>
      renderToStaticMarkup(createElement(MetricCells, { direction, metrics, primary: false }));
    const sample = { ...EMPTY_METRICS, availableOutgoingKbps: 2500, qualityLimitationReason: "cpu", jitterMs: 3 };
    const sending = details("send", sample);
    expect(sending).toContain(t("en", "stats.outgoing"));
    expect(sending).toContain("2500 kbps");
    expect(sending).toContain(t("en", "stats.qualityState"));
    expect(sending).toContain(t("en", "stats.quality.cpu"));

    const receiving = details("receive", sample);
    expect(receiving).toContain(t("en", "stats.jitter"));
    for (const html of [receiving, details("send", EMPTY_METRICS)]) {
      expect(html).not.toContain(t("en", "stats.outgoing"));
      expect(html).not.toContain(t("en", "stats.qualityState"));
      expect(html).not.toContain(t("en", "stats.quality.normal"));
    }
  });

  it("renders a calm outbound limitation notice in ChannelConnectionReport for selected outgoing video only", () => {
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

    const sender = limited.find(sample => sample.direction === "send" && sample.media === "video")!;
    const cpu = { ...sender, connectionId: "second", metrics: { ...sender.metrics, qualityLimitationReason: "cpu" } };
    const mixed = renderToStaticMarkup(createElement(ChannelConnectionReport, {
      state, roomId, sessionId, topology, metrics: [...limited, cpu],
    }));
    // Two layers to the same peer can report different limits.
    const generic = t("en", "connection.qualityLimitedBandwidth");
    expect(mixed).toContain(generic);
    expect(mixed).toContain(t("en", "connection.qualityLimitedCpu"));

    const viewer = state.users.find(user => user.id === state.sessions.find(session => session.id === sender.peerId)!.userId)!;
    const other = { ...cpu, peerId: "host", pairId: "pair-host" };
    state.pairs.find(pair => pair.id === other.pairId)!.outgoing.push({
      id: other.flowId, publicationId: other.publicationId, selected: true, inputFlowId: null,
    });
    const report = (extra: typeof sender = other) => renderToStaticMarkup(createElement(ChannelConnectionReport, {
      state, roomId, sessionId, topology, metrics: [...limited, extra],
    }));
    expect(report()).toContain(t("en", "connection.qualityLimitedBandwidthTo", { name: viewer.name }));
    expect(report({ ...other, metrics: sender.metrics })).toContain(generic);
    const transit = topology.transitSession;
    topology.transitSession = sender.peerId;
    expect(report()).toContain(generic);
    topology.transitSession = transit;
    state.users.find(user => user.id === "host-user")!.name = viewer.name;
    expect(report()).toContain(generic);
    viewer.name = "";
    expect(report()).toContain(generic);

    const clear = metrics.map(sample => ({ ...sample, metrics: { ...sample.metrics,
      qualityLimitationReason: sample.direction === "receive" ? "cpu" : "none" } }));
    clear.push({ ...cpu, selected: false });
    const clearHtml = renderToStaticMarkup(createElement(ChannelConnectionReport, {
      state, roomId, sessionId, topology, metrics: clear,
    }));
    expect(clearHtml).not.toContain(t("en", "connection.qualityLimitedBandwidth"));
    expect(clearHtml).not.toContain(t("en", "connection.qualityLimitedCpu"));
  });

  function picturePage() {
    let frame!: VideoFrameRequestCallback;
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
    Object.assign(page, { body: container, defaultView: view, querySelectorAll: () => [] });
    Object.assign(page.documentElement!, { dataset: {} });
    vi.stubGlobal("window", Object.assign(view, { document: page }));
    vi.stubGlobal("getComputedStyle", view.getComputedStyle);
    vi.stubGlobal("MutationObserver", observer);
    vi.stubGlobal("ResizeObserver", observer);
    const create = vi.mocked(page.createElement).getMockImplementation()!;
    vi.mocked(page.createElement).mockImplementation(tag => {
      const node = create(tag);
      Object.assign(node, { children: [], querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 800, height: 450, left: 0, top: 0, right: 800, bottom: 450 }) });
      if (tag === "video") Object.assign(node, {
        dataset: {}, play: async () => {}, pause() {}, readyState: 4, videoWidth: 800, videoHeight: 450,
        requestVideoFrameCallback(callback: VideoFrameRequestCallback) {
          frame = callback;
          return 1;
        }, cancelVideoFrameCallback() {},
      });
      if (tag === "dialog") {
        const dialog = node as unknown as HTMLDialogElement;
        Object.assign(node, { open: false, showModal() { dialog.open = true; }, close() { dialog.open = false; } });
      }
      return node;
    });
    return { root, container, dispatch, page, present: (width = 800, height = 450) =>
      frame(0, { width, height } as VideoFrameCallbackMetadata) };
  }

  it.each(["old picture", "offer first", "picture first", "cancel", "leave"] as const)(
    "resumes remote control only on the replacement route's composited picture (%s)", async order => {
      const { root, container, dispatch, present } = picturePage();
      Object.assign(window, { matchMedia: () => new EventTarget(), clearInterval });
      vi.stubGlobal("IntersectionObserver", window.IntersectionObserver);
      vi.stubGlobal("MediaStream", class extends EventTarget {
        readonly id = crypto.randomUUID();
        getAudioTracks() { return []; }
      });
      const route = (flowId: string) => {
        const events = new EventTarget();
        const sent: { type: string; intent?: string }[] = [];
        const input: InputTransport = {
          route: { publicationId: "screen", pairId: "pair", flowId },
          readyState: "open", bufferedAmount: 0, close: vi.fn(),
          addEventListener: events.addEventListener.bind(events),
          removeEventListener: events.removeEventListener.bind(events),
          send(data) { sent.push(JSON.parse(data)); },
        };
        const picture = { flowId, stream: new MediaStream(), selected: true, switchReady: false };
        const emit = (state: object) => act(() => {
          events.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(state) }));
        });
        const retire = () => act(() => {
          Object.assign(input, { readyState: "closed", routeChanging: true });
          events.dispatchEvent(new Event("close"));
        });
        return { input, picture, sent, emit, retire };
      };
      const old = route("old"), next = route("next");
      const show = (input: InputTransport, picture: typeof old.picture) => act(() => root.render(createElement(ChannelVideo, {
        input, inputs: [picture], owned: false, localSource: false, label: "Screen",
        onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
      })));
      const press = (key: "remote.request" | "remote.stop") => act(() => {
        const button = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === t("en", key));
        expect(button).toBeDefined();
        dispatch("click", button);
      });
      const ready = { state: "ready", mode: "ask", platform: "windows" };
      const offer = { ...ready, capabilities: ["remoteControl", "route-resume"] };
      const resumes = () => next.sent.filter(command => command.type === "resume");
      try {
        await show(old.input, old.picture);
        expect(old.sent).toHaveLength(0);
        await act(() => present());
        await act(() => vi.dynamicImportSettled());
        expect(old.sent.some(command => command.type === "sync")).toBe(true);
        await old.emit(ready);
        await press("remote.request");
        const intent = old.sent.find(command => command.type === "request")?.intent;
        expect(intent).toBeTruthy();
        await old.emit({ ...ready, state: "active", intent, grant: "a".repeat(64) });
        await old.retire();

        // The new input channel may be visible while the old picture is still selected.
        await show(next.input, order === "old picture" ? old.picture : next.picture);
        if (order === "picture first") await act(() => present());
        expect(resumes()).toEqual([]);
        await next.emit(offer);
        if (order !== "picture first") expect(resumes()).toEqual([]);
        if (order === "cancel") await press("remote.stop");
        if (order === "leave") await act(() => root.render(null));
        if (order === "old picture") {
          await show(next.input, next.picture);
          expect(resumes()).toEqual([]);
        }
        if (order !== "picture first" && order !== "leave") await act(() => present());
        await next.emit(offer);
        expect(resumes()).toEqual(order === "cancel" || order === "leave" ? [] : [{ type: "resume", intent }]);
      } finally {
        await act(() => root.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["gap", "failure"])("keeps the fullscreen container and theater during a picture %s until the viewer leaves", async gap => {
    const { root, container, present, dispatch } = picturePage();
    Object.assign(window, { matchMedia: () => new EventTarget(), clearInterval });
    vi.stubGlobal("IntersectionObserver", window.IntersectionObserver);
    const setTheater = vi.fn(), onFocus = vi.fn();
    const track = Object.assign(new EventTarget(), { readyState: "live" });
    const picture = Object.assign(new EventTarget(), { id: "screen", getAudioTracks: () => [track] }) as unknown as MediaStream;
    const render = (state: "playing" | "waiting" | "left") => act(() => root.render(createElement(ChannelStage, {
      companion: "none", theaterId: "pic", onTheater: setTheater, focusedId: state === "left" ? null : "pic", canSubscribe: true,
      sources: state === "left" ? [] : [{
        kind: "screen", id: "pic", roomId: "room", userId: "friend", name: "Friend", roomName: "Room",
        source: { kind: "screen", name: null }, title: null, owned: false, localSource: false,
        subscribed: true, paused: false, audience: [], pictureAdmitted: true,
        stream: state === "playing" ? picture : undefined,
        deliveryFailed: state === "waiting" && gap === "failure",
        stage: { step: state === "playing" ? "ready" : "routing", since: performance.now() },
      }],
      onFocus, onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
    })));
    const video = () => container.getElementsByTagName("video")[0];
    try {
      await render("playing");
      await act(async () => { present(); });
      const previous = video();
      const fullscreen = previous.parentNode!;
      const button = (key: "playback.mute" | "playback.unmute" | "viewer.theater.exit") => Array.from(container.getElementsByTagName("button"))
        .find(node => node.getAttribute("aria-label") === t("en", key));
      await act(async () => { dispatch("click", button("playback.mute")!); });
      expect(button("playback.unmute")).toBeDefined();
      expect(setTheater).not.toHaveBeenCalled();
      const frame = () => (previous as unknown as HTMLVideoElement).srcObject;
      const words = () => Array.from(container.getElementsByTagName("span")).filter(node => node.getAttribute("role") === "status").map(node => node.textContent);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      await render("waiting");
      expect.soft(Array.from(container.getElementsByTagName("div")).some(node => node === fullscreen)).toBe(true);
      expect.soft(setTheater).not.toHaveBeenCalledWith(null);
      // A picture that may still return keeps its last frame, without a word, for as long as a loss counts as brief.
      if (gap === "gap") {
        expect.soft(frame()).toBe(picture);
        expect.soft(words()).toEqual([]);
        await act(async () => { vi.advanceTimersByTime(BRIEF_LOSS_MS); });
      }
      expect.soft(frame()).toBeNull();
      expect.soft(words()).not.toEqual([]);
      vi.useRealTimers();
      await render("playing");
      await act(async () => { present(); });
      expect.soft(video().parentNode === fullscreen).toBe(true);
      expect.soft(button("playback.unmute")).toBeDefined();
      await act(async () => { dispatch("click", button("viewer.theater.exit")!); });
      expect(setTheater).toHaveBeenCalledWith(null);
      expect(onFocus).not.toHaveBeenCalled();
      setTheater.mockClear();
      await render("left");
      expect(setTheater).toHaveBeenCalledWith(null);
      expect(video()).toBeFalsy();
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(["return", "dismiss"] as const)("keeps a picture's tile, place and full screen until %s", async outcome => {
    const { root, container, present } = picturePage();
    Object.assign(window, { matchMedia: () => new EventTarget(), clearInterval });
    vi.stubGlobal("IntersectionObserver", window.IntersectionObserver);
    const setTheater = vi.fn();
    const stream = (id: string) => Object.assign(new EventTarget(), { id, getAudioTracks: () => [] }) as unknown as MediaStream;
    const place = (id: string) => ({ id, roomId: "room", userId: "friend", name: "Friend", roomName: "Room" });
    const screen = (id: string, predecessor?: string): ChannelStageSource => ({ ...place(id), kind: "screen", source: { kind: "screen", name: null },
      title: null, owned: false, localSource: false, subscribed: true, paused: false, audience: [], pictureAdmitted: true,
      predecessor: predecessor ? { kind: "screen", id: predecessor } : undefined, stream: stream(id), stage: { step: "ready", since: performance.now() } });
    const away: ChannelStageSource = { ...place("one"), kind: "waiting", sourceKind: "screen", recovering: true, roomAway: true,
      title: "Screen", onClose: vi.fn() };
    const watch = (id: string, predecessor?: string): ChannelStageSource => ({ ...place(id), kind: "watch", title: "Video", owned: false,
      subscribed: true, awaitingSource: true, paused: false, website: false, addressed: true, browserSource: false, originalPageAvailable: false,
      audience: [], predecessor: predecessor ? { kind: "watch", id: predecessor } : undefined, onFocusWindow: vi.fn(), onJoin: vi.fn(),
      onLeave: vi.fn(), onStop: vi.fn(), onResume: vi.fn(), onPlayback: vi.fn() });
    const render = (theaterId: string, sources: ChannelStageSource[]) => act(() => root.render(createElement(ChannelStage, {
      companion: "none", theaterId, onTheater: setTheater, focusedId: null, canSubscribe: true, sources,
      onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
      onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
    })));
    const tiles = () => Array.from(container.getElementsByTagName("article"));
    const ids = () => tiles().map(tile => tile.getAttribute("data-source-id"));
    try {
      const other = screen("two");
      const one = screen("one");
      await render("one", [one]);
      await act(async () => { present(); });
      await render("one", [one, other]);
      const before = tiles(), player = before[0].getElementsByTagName("video")[0].parentNode;
      // The page lists what it waits for after what plays.
      await render("one", [other, away]);
      expect(ids()).toEqual(["one", "two"]);
      expect(tiles().every((tile, index) => tile === before[index])).toBe(true);
      expect(before[0].getElementsByTagName("video")[0]?.parentNode === player).toBe(true);
      if (outcome === "dismiss") {
        const video = before[0].getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
        const sibling = before[1].getElementsByTagName("video")[0];
        expect(video.srcObject).toBeTruthy();
        await render("", [other, { ...away, hidden: true }]);
        expect(before[0].hasAttribute("hidden")).toBe(true);
        await render("", [other]);
        expect(video.srcObject).toBeNull();
        expect(ids()).toEqual(["two"]);
        expect(tiles()[0].getElementsByTagName("video")[0] === sibling).toBe(true);
        return;
      }
      await render("next", [other, screen("next", "one")]);
      expect(ids()).toEqual(["next", "two"]);
      expect(tiles().every((tile, index) => tile === before[index])).toBe(true);
      expect(setTheater).not.toHaveBeenCalled();
      // A share that merely follows another one stands in a tile of its own.
      await render("next", [other, screen("next", "one"), screen("third", "one")]);
      expect(ids()).toEqual(["next", "two", "third"]);
      // So does a video watched together.
      await render("video", [watch("video"), other]);
      const video = tiles()[ids().indexOf("video")], order = ids();
      await render("video again", [other, watch("video again", "video")]);
      expect(ids()).toEqual(order.map(id => id === "video" ? "video again" : id));
      expect(tiles()[ids().indexOf("video again")] === video).toBe(true);
      expect(setTheater).not.toHaveBeenCalled();
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the linked diagnostic download and its result when the first picture replaces the wait", async () => {
    const { root, container, dispatch, present } = picturePage();
    const diagnosticInstance = crypto.randomUUID();
    const port = { postMessage: vi.fn(), close: vi.fn() };
    const popup = { postMessage: vi.fn(), close: vi.fn(), closed: false };
    Object.assign(window, { open: () => popup, setInterval, clearInterval });
    const origin = "http://127.0.0.1:39721";
    vi.stubGlobal("location", new URL("https://room.example/"));
    vi.spyOn(debug, "exportBrowserDebug").mockResolvedValue('{"partial":false}');
    const reply = (data: object, ports: typeof port[] = []) =>
      window.dispatchEvent(Object.assign(new Event("message"), { origin, source: popup, data, ports }));
    const press = (label: string) => act(async () => {
      const button = Array.from(container.getElementsByTagName("button"))
        .find(button => button.getAttribute("aria-label") === label || button.textContent === label);
      expect(button, label).toBeDefined();
      dispatch("click", button);
    });
    const stream = Object.assign(new EventTarget(), { id: "screen", getAudioTracks: () => [] }) as unknown as MediaStream;
    try {
      await act(() => root.render(createElement(DiagnosticScope, { value: { diagnosticApp: { port: 39721, diagnosticInstance, signal: new AbortController().signal } } },
        createElement(ChannelStage, {
          companion: "none", theaterId: null, onTheater: vi.fn(), focusedId: null, canSubscribe: true,
          sources: [{
            kind: "screen", id: "pic", roomId: "room", userId: "friend", name: "Friend", roomName: "Room",
            source: { kind: "screen", name: null }, title: null, owned: false, localSource: false,
            subscribed: true, paused: false, audience: [], pictureAdmitted: true, stream,
            stage: { step: "connecting", since: performance.now() - LONG_WAIT_MS },
          }],
          onFocus() {}, onWatch() {}, onUnwatch() {}, async onPause() {}, onStop() {},
          onPlaybackSettings() {}, onInputPolicy: async () => {},
          onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
        }))));
      await press(t("en", "screen.troubleConnecting"));
      await press(t("en", "report.title"));
      await press(t("en", "debug.exportAction"));
      await act(async () => { reply({ type: "piik-diagnostic-ready-v2", diagnosticInstance }, [port]); });
      expect(port.postMessage).toHaveBeenCalledOnce();
      expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "piik-diagnostic-report" }));
      expect(popup.postMessage).not.toHaveBeenCalled();
      await act(async () => { present(); });
      expect(popup.close).not.toHaveBeenCalled();
      expect(port.close).not.toHaveBeenCalled();
      await act(async () => { reply({ type: "piik-diagnostic-result", state: "dispatched", partial: false }); });
      expect(container.textContent).toContain(t("en", "debug.pageAndApp"));
      expect(port.close).toHaveBeenCalledOnce();
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each([undefined, "AV1"])("keeps a rejected picture visible as a failure through an empty video frame (%s)", async unsupportedCodec => {
    const { root, container, page, present } = picturePage();
    Object.assign(window, { matchMedia: () => new EventTarget(), clearInterval });
    vi.stubGlobal("IntersectionObserver", window.IntersectionObserver);
    const stream = Object.assign(new EventTarget(), { id: "screen", getAudioTracks: () => [] }) as unknown as MediaStream;
    const message = unsupportedCodec ? t("en", "channel.error.viewerCodecUnsupported", { codec: unsupportedCodec }) : t("en", "diagnosis.noPicture");
    try {
      await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document }, createElement(ChannelStage, {
        companion: "none", theaterId: null, onTheater: vi.fn(), focusedId: "pic", canSubscribe: true,
        sources: [{
          kind: "screen", id: "pic", roomId: "room", userId: "friend", name: "Friend", roomName: "Room",
          source: { kind: "screen", name: null }, title: null, owned: false, localSource: false,
          subscribed: true, paused: false, audience: [], stream, deliveryFailed: true, unsupportedCodec,
          videoUnavailable: !unsupportedCodec, stage: { step: "connected" },
        }],
        onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(), onRetryPicture: vi.fn(),
        onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
      }))));
      await act(() => present(0, 0));
      expect(container.textContent).toContain(message);
      const retry = Array.from(container.getElementsByTagName("button")).some(node => node.getAttribute("aria-label") === t("en", "screen.retryPicture"));
      expect(retry).toBe(!unsupportedCodec);
      await act(() => present());
      expect(container.textContent).not.toContain(message);
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("keeps picture help and the waiting game through capacity retries until the first picture", async () => {
    const { root, container, page, dispatch, present } = picturePage();
    Object.assign(window, { matchMedia: () => new EventTarget(), clearInterval, __piikWaitingGame: { lend: vi.fn() } });
    vi.stubGlobal("IntersectionObserver", window.IntersectionObserver);
    const picture = Object.assign(new EventTarget(), { id: "screen", getAudioTracks: () => [] }) as unknown as MediaStream;
    const render = (step: "routing" | "connecting" | "connected" | "ready") => act(() => root.render(
      createElement(SurfaceDocument.Provider, { value: page as unknown as Document }, createElement(ChannelStage, {
        companion: "none", theaterId: null, onTheater: vi.fn(), focusedId: "pic", canSubscribe: true,
        sources: [{
          kind: "screen", id: "pic", roomId: "room", userId: "friend", name: "Friend", roomName: "Room",
          source: { kind: "screen", name: null }, title: null, owned: false, localSource: false,
          subscribed: true, paused: false, audience: [], stream: step === "ready" ? picture : undefined,
          stage: { step, waitingForCapacity: step !== "ready", peer: step === "routing" ? undefined : { name: "Relay", sharer: false } },
        }],
        onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(), onRetryPicture: vi.fn(),
        onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
      }))));
    const button = (key: "screen.pictureHelp" | "screen.retryPicture" | "waitingGame.play") =>
      Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === t("en", key));
    const dialog = () => container.getElementsByTagName("dialog")[0];
    try {
      await render("routing");
      await act(() => dispatch("click", button("screen.pictureHelp")!));
      const help = dialog();
      expect(help.textContent).toContain(t("en", "screen.waitingForCapacity"));
      const game = button("waitingGame.play")!;
      const comic = game.getElementsByTagName("svg")[0];
      expect(comic).toBeDefined();
      for (const step of ["connected", "routing", "connecting"] as const) {
        await render(step);
        expect.soft(dialog() === help, step).toBe(true);
        expect.soft(!!button("screen.retryPicture"), step).toBe(false);
        expect.soft(button("waitingGame.play") === game, step).toBe(true);
        expect.soft(game.hasAttribute("disabled"), step).toBe(false);
        expect.soft(game.getElementsByTagName("svg")[0] === comic, step).toBe(true);
      }
      await render("ready");
      await act(async () => { present(); });
      expect(dialog()).toBeUndefined();
      expect(button("waitingGame.play")).toBeUndefined();
      expect(container.textContent).not.toContain(t("en", "screen.waitingForCapacity"));
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each([undefined, "AV1"])("keeps picture help specific to the failure when UDP preparation is unsuccessful (codec %s)", async unsupportedCodec => {
    const { root, container, dispatch, page } = picturePage();
    const onRetry = vi.fn(), onOpenRoomRelaySettings = vi.fn(), onOpenConnections = vi.fn();
    try {
      await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
        createElement(ChannelStage, {
          companion: "none",
          theaterId: null, onTheater: vi.fn(),
          focusedId: null,
          canSubscribe: true,
          onOpenConnections,
          selectedRoomId: "room",
          sources: [{
            kind: "screen", id: "pic", roomId: "room", userId: "friend", name: "Friend", roomName: "Room",
            source: { kind: "screen", name: null }, title: null, owned: false, localSource: false,
            subscribed: true, paused: false, audience: [], pictureAdmitted: true, deliveryFailed: true, unsupportedCodec,
            stage: { step: "connecting", udpPreparation: "unsuccessful" },
            onOpenRoomRelaySettings,
          }],
          onFocus() {}, onWatch() {}, onUnwatch() {}, onRetryPicture: onRetry, async onPause() {}, onStop() {},
          onPlaybackSettings() {}, onInputPolicy: async () => {},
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
      if (unsupportedCodec) {
        expect(text).toContain(t("en", "channel.error.viewerCodecUnsupported", { codec: unsupportedCodec }));
        expect(text).not.toContain(t("en", "diagnosis.udpBlocked"));
        expect(text).not.toContain(t("en", "diagnosis.enableForwarding"));
        expect(text).not.toContain(t("en", "screen.retryPicture"));
        return;
      }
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
      subscribed: true, paused: false, audience: [], pictureAdmitted: true,
    };
    const stageProps: Omit<ChannelStageProps, "sources"> = {
      companion: "none", theaterId: null, onTheater: vi.fn(), focusedId: null, canSubscribe: true,
      onFocus() {}, onWatch() {}, onUnwatch() {}, onRetryPicture: vi.fn(), async onPause() {}, onStop() {},
      onPlaybackSettings() {}, onInputPolicy: async () => {},
      onInputSimultaneous: async () => {}, onInputShortcut: async () => ({ key: 1, available: false }),
    };
    const fresh = renderToStaticMarkup(createElement(ChannelStage, {
      ...stageProps, sources: [{ ...baseSource, stage: { step: "connecting", since: performance.now() } }],
    }));
    // Before the long wait the actions only hold their place: hidden and inert, so their arrival moves nothing.
    expect(fresh).toContain('<div class="c3-monitor-wait-actions" data-later="true" inert="">');
    expect(fresh).toContain('aria-label="No video?"');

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

  function mountScreen() {
    const frames = new Map<object, () => void>(), autoplay = { refused: false };
    const { root, container, dispatch } = mountReactDOM();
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
        children: [], hidePopover() {}, querySelectorAll: () => [], getBoundingClientRect: () => ({ width: 800, height: 450, left: 0, top: 0, right: 800, bottom: 450 }),
        ...(tag === "video" ? { paused: true, readyState: 3, volume: 1, dataset: {}, videoWidth: 800, videoHeight: 450,
          play() {
            if (autoplay.refused) return Promise.reject(new DOMException("Not allowed", "NotAllowedError"));
            Object.assign(node, { paused: false }); return Promise.resolve();
          },
          pause() { Object.assign(node, { paused: true }); },
          requestVideoFrameCallback(callback: VideoFrameRequestCallback) {
            frames.set(node, () => callback(0, { width: 800, height: 450 } as VideoFrameCallbackMetadata));
            return 1;
          },
          cancelVideoFrameCallback() { frames.delete(node); } } : {}),
      });
      return node;
    });
    return { root, container, frames, autoplay, dispatch };
  }

  it.each(["reused id", "ended", "paused", "playing"])("keeps the composited replacement after a held frame (%s)", async state => {
    const { root, container, frames } = mountScreen();
    const stream = (id: string) => Object.assign(new EventTarget(), { id, getAudioTracks: () => [] }) as unknown as MediaStream;
    const first = stream("old"), next = stream(state === "reused id" ? first.id : "new");
    const show = (source?: MediaStream, presentation: "full" | "background" = "full") => act(() => root.render(createElement(ChannelVideo, {
      presentation,
      inputs: source ? [{ flowId: "screen", stream: source, selected: true, switchReady: false }] : [],
      owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
    })));
    const videos = () => Array.from(container.getElementsByTagName("video")) as unknown as HTMLVideoElement[];
    try {
      await show(first);
      const old = videos()[0];
      await act(() => frames.get(old)!());
      await show();
      Object.assign(old, { ended: state === "ended", paused: state === "ended" || state === "paused" });
      // Firefox pauses a video element whose stream ended, before its ended event.
      if (state === "ended") firePause(old);
      await show(next);
      const replacement = videos().find(video => video.srcObject === next)!;
      expect(old.srcObject).toBe(first);
      await act(() => frames.get(replacement)!());
      expect(videos()).toHaveLength(1);
      expect(videos()[0] === replacement).toBe(true);
      expect(replacement.srcObject).toBe(next);
      expect(replacement.paused).toBe(state === "paused");
      expect(old.srcObject).toBeNull();
      await show(next, "background");
      await show(next);
      expect(videos()[0] === replacement).toBe(true);
      expect(replacement.paused).toBe(state === "paused");
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])("a person's pause outlasts a time without any picture (paused=%s)", async paused => {
    const { root, container, frames, dispatch } = mountScreen();
    setCopy({ lang: "en" });
    const stream = (id: string) => Object.assign(new EventTarget(), { id, getAudioTracks: () => [] }) as unknown as MediaStream;
    const show = (source?: MediaStream) => act(() => root.render(createElement(ChannelVideo, {
      presentation: "full", inputs: source && [{ flowId: source.id, stream: source, selected: true, switchReady: false }],
      owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
    })));
    const video = (source: MediaStream) => Array.from(container.getElementsByTagName("video"))
      .find(node => (node as unknown as HTMLVideoElement).srcObject === source) as unknown as HTMLVideoElement;
    const first = stream("first"), next = stream("next");
    try {
      await show(first);
      await act(() => frames.get(video(first))!());
      if (paused) await act(() => dispatch("click", Array.from(container.getElementsByTagName("button"))
        .find(node => node.getAttribute("aria-label") === t("en", "playback.pause"))!));
      await show();
      expect(container.getElementsByTagName("video")).toHaveLength(0);
      await show(next);
      const returned = video(next);
      // It needs its first frame before it can stand still.
      expect(returned.paused).toBe(false);
      await act(() => frames.get(returned)!());
      expect(returned.paused).toBe(paused);
      await show();
      await show(first);
      await act(() => frames.get(video(first))!());
      expect(video(first).paused).toBe(paused);
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("a paused picture that returns where the browser refuses to play it offers Play", async () => {
    const { root, container, frames, autoplay, dispatch } = mountScreen();
    setCopy({ lang: "en" });
    const stream = (id: string) => Object.assign(new EventTarget(), { id, getAudioTracks: () => [] }) as unknown as MediaStream;
    const show = (source?: MediaStream) => act(async () => root.render(createElement(ChannelVideo, {
      presentation: "full", inputs: source && [{ flowId: source.id, stream: source, selected: true, switchReady: false }],
      owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
    })));
    const video = () => container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
    const button = (key: "playback.play" | "playback.pause") => Array.from(container.getElementsByTagName("button"))
      .find(node => node.getAttribute("aria-label") === t("en", key) && !node.hasAttribute("disabled"));
    try {
      await show(stream("first"));
      await act(() => frames.get(video())!());
      await act(() => dispatch("click", button("playback.pause")!));
      await show();
      autoplay.refused = true;
      await show(stream("next"));
      expect(video().paused).toBe(true);
      autoplay.refused = false;
      await act(async () => dispatch("click", button("playback.play")!));
      expect(video().paused).toBe(false);
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  function liveStream() {
    const track = (kind: string) => Object.assign(new EventTarget(), { kind, readyState: "live" }) as unknown as MediaStreamTrack;
    class Stream extends EventTarget {
      id = "live";
      constructor(private tracks: MediaStreamTrack[]) { super(); }
      addTrack(t: MediaStreamTrack) { this.tracks.push(t); }
      removeTrack(t: MediaStreamTrack) { this.tracks = this.tracks.filter(other => other !== t); }
      getAudioTracks() { return this.tracks.filter(t => t.kind === "audio"); }
      getVideoTracks() { return this.tracks.filter(t => t.kind === "video"); }
    }
    vi.stubGlobal("MediaStream", Stream);
    vi.stubGlobal("AudioContext", undefined);
    return { Stream, track };
  }

  /** The browser's own pause event. React installs its listener before the player. */
  function firePause(video: HTMLVideoElement) {
    vi.mocked(video.addEventListener).mock.calls.filter(([event]) => event === "pause").slice(1)
      .forEach(([, listener]) => (listener as EventListener)(new Event("pause")));
  }

  function mediaError(video: HTMLVideoElement, code: 3 | 4) {
    // React installs its own listener before the player. An error leaves srcObject attached.
    const listener = vi.mocked(video.addEventListener).mock.calls.findLast(([event]) => event === "error")![1] as () => void;
    Object.assign(video, { paused: true, error: { code } });
    listener();
  }

  it.each(["pause", "pause and resume", "pause first", "error pause", "pause with error", "paused PiP", "held", "withdrawn", "local background", "local PiP", "remote PiP", "publisher paused"] as const)(
    "a sound error respects the playback owner (%s)", async mode => {
      const { root, container, frames, dispatch } = mountScreen();
      const { Stream, track } = liveStream();
      setCopy({ lang: "en" });
      const next = new Stream([track("video")]) as unknown as MediaStream;
      const source = new Stream([track("video"), track("audio")]) as unknown as MediaStream;
      const local = mode.startsWith("local");
      Object.assign(document, { hidden: false, visibilityState: "visible", hasFocus: () => true });
      const onPresentation = vi.fn();
      const show = (status: "live" | "held" | "withdrawn" | "publisher paused" = "live") => act(() => root.render(createElement(ChannelVideo, {
        presentation: "full", owned: local, localSource: local, label: "Screen", onPresentation,
        sourcePaused: status === "publisher paused", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
        stream: local ? source : undefined, inputs: local || status === "withdrawn" ? undefined :
          status === "held" ? [{ flowId: "next", stream: next, selected: true, switchReady: false }] : [{ flowId: "screen", stream: source, selected: true, switchReady: false }],
      })));
      try {
        await show();
        const video = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
        await act(() => frames.get(video)!());
        if (mode.endsWith("PiP")) Object.assign(document, { pictureInPictureElement: video, exitPictureInPicture: vi.fn() });
        const pauseEvent = () => firePause(video);
        if (mode.startsWith("pause")) {
          const button = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === t("en", "playback.pause"))!;
          await act(() => dispatch("click", button));
          expect(video.paused).toBe(true);
          if (mode === "pause and resume") {
            await act(() => dispatch("click", button));
            expect(video.paused).toBe(false);
          }
        }
        if (mode === "held" || mode === "withdrawn" || mode === "publisher paused") await show(mode);
        if (local) {
          Object.assign(document, { hidden: true, visibilityState: "hidden" });
          await act(() => { window.dispatchEvent(new Event("blur")); });
          expect(video.paused).toBe(mode === "local background");
        }
        const play = vi.spyOn(video, "play");
        await act(() => {
          // A user pause may still be queued. The error itself can also pause the element.
          if (mode === "pause first") pauseEvent();
          if (mode === "error pause") { Object.assign(video, { paused: true, error: { code: 3 } }); pauseEvent(); }
          if (mode === "pause with error") { Object.assign(video, { error: { code: 3 } }); pauseEvent(); }
          mediaError(video, 3);
        });
        expect(play).toHaveBeenCalledTimes(mode === "local PiP" || mode === "remote PiP" || mode === "error pause" || mode === "pause and resume" ? 1 : 0);
        if (local) expect(video.muted).toBe(true);
        if (mode === "withdrawn") expect(video.srcObject).toBeNull();
        else if (mode === "held" || mode.startsWith("pause") && mode !== "pause and resume") expect(video.srcObject).toBe(source);
        else expect((video.srcObject as MediaStream).getVideoTracks()[0]).toBe(source.getVideoTracks()[0]);
        if (mode === "publisher paused") {
          await show();
          expect(play).toHaveBeenCalledOnce();
          expect((video.srcObject as MediaStream).getVideoTracks()[0]).toBe(source.getVideoTracks()[0]);
        }
        if (mode === "local background") {
          Object.assign(document, { hidden: false, visibilityState: "visible" });
          await act(() => { window.dispatchEvent(new Event("focus")); });
          expect(play).toHaveBeenCalledOnce();
          expect(video.muted).toBe(true);
        }
        expect(onPresentation.mock.calls.map(([, , state]) => state)).not.toContain("failed");
      } finally {
        await act(() => root.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    });

  it.each([3, 4, "fallback", "stale play"] as const)("a picture-only failure reaches the viewer once (%s)", async scenario => {
    const { root, container, frames } = mountScreen();
    const { Stream, track } = liveStream();
    const source = new Stream(typeof scenario === "number" ? [track("video")] : [track("video"), track("audio")]) as unknown as MediaStream;
    const onPresentation = vi.fn();
    vi.spyOn(performance, "now").mockReturnValue(100_000);
    try {
      await act(() => root.render(createElement(ChannelVideo, {
        presentation: "full", inputs: [{ flowId: "screen", stream: source, selected: true, switchReady: false }], onPresentation,
        owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
      })));
      const video = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
      await act(() => frames.get(video)!());
      const play = vi.spyOn(video, "play");
      expect(video.srcObject).toBe(source);
      if (typeof scenario === "number") {
        await act(() => mediaError(video, scenario));
        expect.soft(play).not.toHaveBeenCalled();
        expect(onPresentation).toHaveBeenCalledWith("screen", source, "failed", scenario);
        return;
      }
      let reject!: (error: Error) => void;
      if (scenario === "stale play") play.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
      await act(() => mediaError(video, 3));
      expect((video.srcObject as MediaStream).getAudioTracks()).toEqual(source.getAudioTracks());
      await act(() => mediaError(video, 3));
      const alone = video.srcObject as MediaStream;
      expect(alone.getAudioTracks()).toEqual([]);
      expect(alone.getVideoTracks()).toEqual(source.getVideoTracks());
      Object.assign(video, { error: null });
      await act(() => frames.get(video)!());
      if (scenario === "stale play") {
        await act(async () => reject(new DOMException("old play", "NotSupportedError")));
        expect(onPresentation.mock.calls.map(([, , state]) => state)).not.toContain("failed");
        return;
      }
      await act(() => mediaError(video, 4));
      expect.soft(play).toHaveBeenCalledTimes(2);
      expect.soft(video.srcObject === alone).toBe(true);
      expect(onPresentation).toHaveBeenCalledWith("screen", source, "failed", 4);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each(["candidate", "selected", "old callback", "different srcObject"] as const)("a reused video requires a frame from its current load (%s)", async mode => {
    const { root, container, frames } = mountScreen();
    const { Stream, track } = liveStream();
    const floor = new Stream([track("video")]) as unknown as MediaStream;
    const next = new Stream([track("video"), track("audio")]) as unknown as MediaStream;
    const onPresentation = vi.fn();
    const show = (localSource: boolean, swapped: boolean) => act(() => root.render(createElement(ChannelVideo, {
      presentation: "full", inputs: [
        ...(!swapped ? [{ flowId: "floor", stream: floor, selected: true, switchReady: false }] : []),
        { flowId: "next", stream: next, selected: swapped, switchReady: false },
      ], onPresentation, owned: false, localSource, label: "Screen", onPlaybackSettings: vi.fn(),
      theaterMode: false, onToggleTheater: vi.fn(),
    })));
    const videos = () => Array.from(container.getElementsByTagName("video")) as unknown as HTMLVideoElement[];
    const states = () => onPresentation.mock.calls.filter(([id]) => id === "next").map(([, , state]) => state);
    try {
      await show(false, mode === "selected");
      for (const el of videos()) Object.defineProperty(el.dataset, "selected", { get: () => el.getAttribute("data-selected") });
      const candidate = videos().find(v => v.srcObject === next)!;
      const stale = frames.get(candidate)!;
      if (mode === "different srcObject") {
        onPresentation.mockClear();
        candidate.srcObject = floor;
        await act(() => stale());
        expect(states()).not.toContain("prepared");
        expect(states()).not.toContain("shown");
        return;
      }
      if (mode !== "old callback") {
        await act(() => stale());
        expect(states()).toContain(mode === "selected" ? "shown" : "prepared");
      }
      onPresentation.mockClear();
      await show(true, mode === "selected");
      expect(videos().includes(candidate)).toBe(true);
      expect(candidate.getAttribute("data-composited")).toBe("false");
      expect(frames.get(candidate)).not.toBe(stale);
      if (mode === "old callback") await act(() => stale());
      expect(states()).not.toContain("prepared");
      expect(states()).not.toContain("shown");
      await show(true, true);
      expect(states()).not.toContain("shown");
      await act(() => frames.get(candidate)!());
      expect(states()).toContain("shown");
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(["held", "reused", "error"] as const)("remote requests wait for a current frame (%s)", async mode => {
    const { root, container, frames, dispatch } = mountScreen();
    setCopy({ lang: "en" });
    const { Stream, track } = liveStream();
    const stream = new Stream([track("video"), track("audio")]) as unknown as MediaStream;
    const next = new Stream([track("video")]) as unknown as MediaStream;
    const events = new EventTarget(), sent: string[] = [];
    const input: InputTransport = {
      route: { publicationId: "screen", pairId: "pair", flowId: "screen" },
      readyState: "open", bufferedAmount: 0, close: vi.fn(),
      addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
      send(data) { sent.push(JSON.parse(data).type); },
    };
    const onPresentation = vi.fn();
    const show = (source: MediaStream, localSource = false) => act(() => root.render(createElement(ChannelVideo, {
      input, inputs: [{ flowId: "screen", stream: source, selected: true, switchReady: false }],
      onPresentation, owned: false, localSource, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
    })));
    const videos = () => Array.from(container.getElementsByTagName("video")) as unknown as HTMLVideoElement[];
    const button = () => Array.from(container.getElementsByTagName("button")).find(el => el.getAttribute("aria-label") === t("en", "remote.request"))!;
    try {
      await show(stream);
      const old = videos()[0];
      Object.defineProperty(old.dataset, "selected", { get: () => old.getAttribute("data-selected") });
      await act(() => frames.get(old)!());
      await act(() => vi.dynamicImportSettled());
      expect(sent).toContain("sync");
      await act(() => { events.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ state: "ready", mode: "ask", platform: "windows" }) })); });
      expect(button().hasAttribute("disabled")).toBe(false);
      onPresentation.mockClear();
      if (mode === "held") {
        await show(next);
        await act(() => mediaError(old, 3));
      } else if (mode === "reused") await show(stream, true);
      else await act(() => mediaError(old, 3));
      const target = videos().at(-1)!;
      if (mode === "held") {
        expect(target === old).toBe(false);
        Object.defineProperty(target.dataset, "selected", { get: () => target.getAttribute("data-selected") });
      }
      await act(() => dispatch("click", button()));
      expect(sent).not.toContain("request");
      expect(onPresentation.mock.calls.filter(([, , state]) => state === "shown")).toEqual([]);
      const retired = mode === "held" ? frames.get(old) : undefined;
      await act(() => frames.get(target)!());
      if (retired) await act(() => retired());
      const selectedStream = mode === "held" ? next : stream;
      expect(onPresentation).toHaveBeenCalledWith("screen", selectedStream, "shown");
      expect(onPresentation.mock.calls.filter(([, , state]) => state === "shown").every(([, source]) => source === selectedStream)).toBe(true);
      expect(button().hasAttribute("disabled")).toBe(false);
      await act(() => dispatch("click", button()));
      expect(sent.filter(kind => kind === "request")).toHaveLength(1);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each(["restart", "picture only", "ready"])("a candidate must composite again after sound recovery (%s)", async mode => {
    const { root, container, frames } = mountScreen();
    const { Stream, track } = liveStream();
    const floor = new Stream([track("video")]) as unknown as MediaStream;
    const next = new Stream([track("video"), track("audio")]) as unknown as MediaStream;
    const onPresentation = vi.fn();
    const show = (swap = false, ready = false) => act(() => root.render(createElement(ChannelVideo, {
      presentation: "full", inputs: [
        ...(!swap ? [{ flowId: "floor", stream: floor, selected: true, switchReady: false }] : []),
        { flowId: "next", stream: next, selected: swap, switchReady: ready },
      ], onPresentation, owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(),
      theaterMode: false, onToggleTheater: vi.fn(),
    })));
    const videos = () => Array.from(container.getElementsByTagName("video")) as unknown as HTMLVideoElement[];
    const states = () => onPresentation.mock.calls.filter(([id]) => id === "next").map(([, , state]) => state);
    try {
      await show();
      const old = videos().find(v => v.srcObject === floor)!;
      const candidate = videos().find(v => v.srcObject === next)!;
      await act(() => frames.get(old)!());
      await act(() => frames.get(candidate)!());
      expect(states().at(-1)).toBe("prepared");
      if (mode === "ready") await show(false, true);
      onPresentation.mockClear();
      await act(() => mediaError(candidate, 3));
      if (mode === "picture only") await act(() => mediaError(candidate, 3));
      await show(false, mode === "ready");
      expect(states().at(-1)).toBe("waiting");
      expect(states()).not.toContain("prepared");
      await show(true);
      expect(videos().includes(old)).toBe(true);
      expect(states()).not.toContain("shown");
      await act(() => frames.get(candidate)!());
      expect(videos()).toHaveLength(1);
      expect(videos()[0] === candidate).toBe(true);
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(["preview", "remote", "negotiated"])("keeps local stream keys out of playback diagnostics (%s)", async mode => {
    const { root, container, frames } = mountScreen();
    const { Stream, track } = liveStream();
    Object.assign(document, { hidden: false, hasFocus: () => true });
    const source = new Stream([track("video"), track("audio")]);
    source.id = "local-msid-marker";
    const stream = source as unknown as MediaStream;
    const flow = mode === "negotiated";
    const before = JSON.parse(await debug.exportBrowserDebug()).history.lastSequence ?? 0;
    try {
      await act(() => root.render(createElement(ChannelVideo, {
        presentation: "full", stream, localSource: mode === "preview", owned: mode === "preview",
        inputs: flow ? [{ flowId: "negotiated-screen", stream, selected: true, switchReady: false }] : undefined,
        label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
      })));
      const video = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
      await act(() => frames.get(video)!());
      await act(() => mediaError(video, 3));
      for (const includeNetworkAddresses of [false, true]) {
        const raw = await debug.exportBrowserDebug({ includeNetworkAddresses });
        expect(raw).not.toContain(source.id);
        const { events, state } = JSON.parse(raw);
        const playback = state.find((e: { scope: string; event: string }) => e.scope === "playback" && e.event === "snapshot");
        expect(playback.details.role).toBe(mode === "preview" ? "local-preview" : "remote-presentation");
        if (flow) expect(playback.details.flowId).toBe("negotiated-screen");
        else expect(playback.details).not.toHaveProperty("flowId");
        const failures = events.filter((e: { event: string; sequence: number }) => e.event === "live-sound-broken" && e.sequence > before);
        if (mode === "preview") expect(failures).toHaveLength(0);
        else {
          expect(failures).toHaveLength(1);
          expect(failures[0].details).toStrictEqual({ mediaErrorCode: 3, shared: false, again: false });
        }
      }
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });


  it("starts a live picture and its sound again when the sound breaks, and leaves out sound that breaks right away", async () => {
    const { root, container, frames } = mountScreen();
    const { Stream, track } = liveStream();
    const picture = track("video"), audio = track("audio"), source = new Stream([picture, audio]) as unknown as MediaStream;
    const clock = vi.spyOn(performance, "now").mockReturnValue(100_000);
    const onPresentation = vi.fn();
    try {
      await act(() => root.render(createElement(ChannelVideo, {
        presentation: "full", inputs: [{ flowId: "screen", stream: source, selected: true, switchReady: false }], onPresentation,
        owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
      })));
      const video = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
      await act(() => frames.get(video)!());
      const breaks = async (at: number) => {
        clock.mockReturnValue(at);
        await act(() => mediaError(video, 3));
        expect(video.paused).toBe(false);
        const playing = video.srcObject as MediaStream;
        return [playing.getVideoTracks(), playing.getAudioTracks()];
      };
      expect(await breaks(200_000)).toEqual([[picture], [audio]]);
      // The browser reports sound that cannot play only once the element knows its picture.
      Object.assign(video, { readyState: 0 });
      expect(await breaks(300_000)).toEqual([[picture], []]);
      Object.assign(video, { readyState: 1 });
      await act(() => vi.mocked(video.addEventListener).mock.calls.filter(([event]) => event === "loadedmetadata").slice(1)
        .forEach(([, listener]) => (listener as EventListener)(new Event("loadedmetadata"))));
      expect((video.srcObject as MediaStream).getAudioTracks()).toEqual([audio]);
      expect(await breaks(300_100)).toEqual([[picture], []]);
      expect(onPresentation.mock.calls.map(([, , state]) => state)).not.toContain("failed");
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])("a picture without its sound gets it back in place when the person asks (muted before: %s)", async muted => {
    setCopy({ lang: "en" });
    const { root, container, frames, dispatch } = mountScreen();
    const { Stream, track } = liveStream();
    const source = new Stream([track("video"), track("audio")]) as unknown as MediaStream;
    try {
      await act(() => root.render(createElement(ChannelVideo, {
        presentation: "full", inputs: [{ flowId: "screen", stream: source, selected: true, switchReady: false }],
        sound: { level: .37, muted }, owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
      })));
      const video = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
      await act(() => frames.get(video)!());
      const speaker = () => Array.from(container.getElementsByTagName("button")).find(button => /sound|mute/i.test(button.getAttribute("aria-label") ?? ""))!;
      await act(() => mediaError(video, 3));
      expect(speaker().getAttribute("aria-label")).toBe(muted ? "Unmute" : "Mute");
      await act(() => mediaError(video, 3));
      const picture = video.srcObject as MediaStream;
      expect(picture.getAudioTracks()).toEqual([]);
      // Pause before restoring the sound.
      Object.assign(video, { paused: true });
      await act(() => vi.mocked(video.addEventListener).mock.calls.filter(([event]) => event === "pause").slice(1)
        .forEach(([, listener]) => (listener as EventListener)(new Event("pause"))));
      // The person's own mute comes first. Unmuting asks for the sound as well.
      expect(speaker().getAttribute("aria-label")).toBe(muted ? "Unmute" : "Can’t play the sound. Click or tap to try again");
      const play = vi.spyOn(video, "play");
      await act(() => dispatch("click", speaker()));
      expect(video).toMatchObject({ muted: false, volume: .37 });
      expect(video.srcObject).toBe(picture);
      expect(picture.getAudioTracks()).toEqual(source.getAudioTracks());
      expect(video.paused).toBe(true);
      expect(play).not.toHaveBeenCalled();
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each([true, false])("a replacement sound track reaches the same picture after fallback without changing mute (%s)", async muted => {
    const { root, container, frames } = mountScreen();
    const { Stream, track } = liveStream();
    const original = track("audio"), replacement = track("audio");
    const source = new Stream([track("video"), original]) as unknown as MediaStream;
    const sound = { level: .37, muted };
    const show = () => act(() => root.render(createElement(ChannelVideo, {
      presentation: "full", inputs: [{ flowId: "screen", stream: source, selected: true, switchReady: false }],
      sound, owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
    })));
    try {
      await show();
      const video = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
      await act(() => frames.get(video)!());
      await act(() => { mediaError(video, 3); mediaError(video, 3); });
      const play = vi.spyOn(video, "play");
      await act(() => setPictureAudio(source, []));
      await act(() => setPictureAudio(source, [replacement]));
      expect((video.srcObject as MediaStream).getAudioTracks()).toEqual([replacement]);
      expect(video).toMatchObject({ muted, volume: sound.level });
      expect(play).not.toHaveBeenCalled();
      await act(() => root.render(null));
      await act(() => setPictureAudio(source, [original]));
      expect(video.srcObject).toBeNull();
      await show();
      const reopened = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
      expect(reopened).toMatchObject({ muted, volume: sound.level });
      expect(reopened.srcObject).toBe(source);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each([{ level: .4, muted: false }, { level: .4, muted: true }, { level: 0, muted: false }, { level: .35, muted: false }])(
    "sound recovery honors the picture's gain and saved intent (%o)", async sound => {
      setCopy({ lang: "en" });
      const { root, container, frames, dispatch } = mountScreen();
      const { Stream, track } = liveStream();
      const source = new Stream([track("video"), track("audio")]) as unknown as MediaStream;
      const gain = { value: 1 }, connected = new Set<MediaStream>();
      vi.stubGlobal("AudioContext", class extends EventTarget {
        state = "running";
        createGain() { return { gain, connect() {}, disconnect() {} }; }
        createMediaStreamSource(stream: MediaStream) {
          return { connect: () => connected.add(stream), disconnect: () => connected.delete(stream) };
        }
        async close() {}
      });
      const onSound = vi.fn();
      const speaker = () => Array.from(container.getElementsByTagName("button")).find(button => /sound|mute/i.test(button.getAttribute("aria-label") ?? ""))!;
      const effectiveGain = () => connected.size ? gain.value : 0;
      try {
        await act(() => root.render(createElement(ChannelVideo, {
          presentation: "full", inputs: [{ flowId: "screen", stream: source, selected: true, switchReady: false }], sound, onSound,
          owned: false, localSource: false, label: "Screen", onPlaybackSettings: vi.fn(), theaterMode: false, onToggleTheater: vi.fn(),
        })));
        const video = container.getElementsByTagName("video")[0] as unknown as HTMLVideoElement;
        await act(() => frames.get(video)!());
        const initial = sound.muted ? 0 : sound.level;
        expect(effectiveGain()).toBe(initial);
        if (sound.level === .35) {
          const sibling = { srcObject: source } as unknown as HTMLMediaElement;
          const leave = liveSound.join(sibling, () => {});
          try {
            await act(() => { liveSound.broken(sibling); });
            expect(liveSound.lost).toBe(false);
            await act(() => { liveSound.broken(sibling); });
            expect(liveSound.lost).toBe(true);
            expect(effectiveGain()).toBe(initial);
            expect(speaker().getAttribute("aria-label")).toBe(t("en", "playback.soundLost"));
            await act(() => dispatch("click", speaker()));
            expect(effectiveGain()).toBe(initial);
          } finally { leave(); }
          return;
        }
        await act(() => { mediaError(video, 3); mediaError(video, 3); });
        expect((video.srcObject as MediaStream).getAudioTracks()).toEqual([]);
        expect(speaker().getAttribute("aria-label")).toBe(t("en", initial ? "playback.soundLost" : "playback.unmute"));
        expect(effectiveGain()).toBe(0);
        // Retrying from another player preserves silence on this one.
        if (!initial) await act(() => liveSound.retry());
        else await act(() => dispatch("click", speaker()));
        expect((video.srcObject as MediaStream).getAudioTracks()).toEqual(source.getAudioTracks());
        expect(onSound.mock.lastCall?.[0]).toEqual(sound);
        expect(effectiveGain()).toBe(initial);
        expect(connected.size).toBe(1);
        expect(video.muted).toBe(true);
      } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
      expect(connected.size).toBe(0);
    });

  it("shows quiet noSound and pictureQuality help links inside viewer PlaybackSettings popover", async () => {
    setCopy({ lang: "en" });
    const renderPopover = async (hasAudioTrack: boolean) => {
      const { root, container } = mountScreen();
      const tracks = hasAudioTrack ? [Object.assign(new EventTarget(), { readyState: "live" })] : [];
      const stream = {
        id: hasAudioTrack ? "with-audio" : "no-audio",
        getAudioTracks: () => tracks,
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

  it("exposes voiceAudio help in Audio & voice settings", async () => {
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
      voiceBusy: () => false, pending: new Set<string>(),
      voiceInput: { deviceId: "", volume: 1, processing: "standard" },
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
    const { root, container } = mountReactDOM();
    const page = container.ownerDocument!;
    const view = Object.assign(new EventTarget(), {
      innerWidth: 1024, innerHeight: 768, HTMLIFrameElement: class {}, performance,
      requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn(),
      getComputedStyle: () => ({ direction: "ltr", getPropertyValue: () => "" }),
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

  it("tells a watch start from a message read when no reply came, and keeps every other failure", async () => {
    const failure = await watchStartAction(async () => { throw new Error("request_timeout"); })().catch(error => error.message);
    for (const lang of ["zh", "zh-Hant", "en", "ja", "ko"] as const) {
      const message = channelErrorPresentation(failure, (key, vars) => t(lang, key, vars)).message;
      expect(message, lang).toBe(t(lang, "channel.error.watchRequestTimeout"));
      expect(message, lang).toContain(t(lang, "host.details"));
    }
    const original = new Error("room_unavailable");
    await expect(watchStartAction(async () => { throw original; })()).rejects.toBe(original);
    const unread = await messageReadAction(async () => { throw new Error("request_timeout"); })().catch(error => error.message);
    expect(channelErrorPresentation(unread, key => t("en", key)).message).toBe(t("en", "conversation.loadFailed"));
  });

  it.each([
    ["request_timeout", "conversation.sendUnconfirmed"], ["unknown_outcome", "conversation.sendUnconfirmed"],
    ["disconnected", "conversation.sendUnconfirmed"], ["room_host_offline", "conversation.sendUnconfirmed"],
    ["room_busy", "channel.error.busy"],
  ] as const)("a chat send ended by %s says whether an answer is missing or the room refused", async (code, copy) => {
    const failure = await messageSendAction(async () => { throw new Error(code); })().catch(error => error.message);
    expect(channelErrorPresentation(failure, key => t("en", key)).message).toBe(t("en", copy));
  });
});
