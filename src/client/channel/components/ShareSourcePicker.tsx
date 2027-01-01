import { nativeCaptureTargetKey } from "../../native/capture-selection";
import { canRequestBrowserCodec, isBetterVideoCodec } from "../../webrtc/video-codec";
import { hasPeerTransport } from "../../webrtc/availability";
import type { RefObject } from "react";
import { CaptureSourcePicker } from "../../components/living/CaptureSourcePicker";
import type { NativeSourceList } from "../../components/living/NativeSourceList";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { QualitySummary } from "../../components/living/QualityPresets";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { shareCodecAction } from "../../ui/error-presentation";
import { useSettingsAction } from "../../ui/use-settings-action";
import { androidAppIntent } from "../../native/activation";
import { useConnectApp } from "../use-connect-app";
import { ObsState, ObsSteps } from "./ChannelExternalInput";
import { shareEncoding, ShareSettings, type ShareState } from "./ShareSettings";
import { ShareFailure } from "./ShareWait";

/**
 * The source picker of one share: a new share's, or a running share's next source. It owns the OBS page, whose
 * values OBS asks for while the page is shown; leaving the page without starting releases them.
 */
export function ShareSourcePicker({ share, id, anchor, panel, open, onOpenChange, returnFocus, roomName, title, switching, onStart, onStartExternal, onWatch, onClose }: {
  share: ShareState; id: string; anchor: RefObject<HTMLElement | null>; panel: RefObject<HTMLDivElement | null>;
  open: boolean; onOpenChange(open: boolean): void; returnFocus(): HTMLElement | null | undefined;
  roomName?: string; title: string; switching: boolean;
  onStart(operation: () => Promise<void>, source: string, title?: string): void;
  /** Starts the OBS share before the picker closes, so that leaving the OBS page keeps its values. */
  onStartExternal(): void;
  onWatch(): void; onClose(): void;
}) {
  const { t } = useCopy();
  const { channel, roomId, target, sharing, externalInput, obsInput, selectedNative, pending, disabled, sources, refreshSources } = share;
  const { startNativeScreen, startScreen } = channel;
  const connectApp = useConnectApp(channel);
  const panelRef = useAnchoredPopover(anchor, panel, { phoneSheet: "full", side: "viewport", returnFocus });
  const browserSupported = hasPeerTransport() && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const cameraSupported = hasPeerTransport() && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
  const settingsShare: ShareState = externalInput
    ? { ...share, sharing: undefined, externalInput: undefined, encoding: shareEncoding(channel, undefined, sources) }
    : share;
  const { codecMode, encodingExecution, softwareAvailable, hardwareAvailable, quality } = settingsShare.encoding;
  const start = (operation: () => Promise<void>, source: string, title?: string) =>
    onStart(shareCodecAction(codecMode, switching ? "change" : "start", operation), source, title);
  let pickerSources: NativeSourceList = sources;
  if (sources.kind === "ready" && sources.windowsCaptureUnavailable) {
    pickerSources = { ...sources, browserFallback: canRequestBrowserCodec(codecMode) };
  } else if (sources.kind === "ready") {
    const supportsCodec = codecMode === "auto" ? sources.codecs.length > 0 : sources.codecs.includes(codecMode);
    if (!supportsCodec) pickerSources = { kind: "unsupported" };
    else if (!sources.strictEncoding && (isBetterVideoCodec(codecMode) || encodingExecution === "hardware")) pickerSources = { kind: "unsupported", reason: "legacy" };
    else if (encodingExecution === "hardware" && !hardwareAvailable) pickerSources = { kind: "unsupported", reason: "hardware" };
    else if (encodingExecution === "software" && !softwareAvailable) pickerSources = { kind: "unsupported", reason: "software" };
  }
  const browserShare = switching && sharing && sharing.sessionId === channel.sessionId && !externalInput && !selectedNative?.current;
  const camera = browserShare && sharing.source?.kind === "camera";
  const currentCamera = camera
    ? channel.streams.get(sharing.id)?.getVideoTracks()
      .find(track => track.readyState === "live")?.getSettings().deviceId
    : undefined;
  const currentNative = switching && selectedNative?.current && selectedNative.target.kind !== "picker"
    ? selectedNative : undefined;
  const currentBrowser = browserShare && !camera;
  const initialTab = currentNative ? currentNative.target.kind : camera ? "camera" : currentBrowser ? "browser" : "window";
  const pickerOptions = selectedNative ?? channel.captureOptions;
  const obsPage = useSettingsAction(open, target?.id);
  const openObsPage = () => { if (target) void obsPage.run(() => channel.prepareExternalScreen(roomId, target)); };
  const leaveObsPage = () => { if (target) void channel.releaseExternalScreen(roomId, target).catch(() => {}); };
  return <div ref={panelRef} id={id} popover="auto" className="lr-anchored-card c3-share-picker"
    onBeforeToggle={event => {
      // The browser can combine a close and reopen into a single open toggle.
      if (event.target === event.currentTarget && event.newState === "closed") onOpenChange(false);
    }}
    onToggle={event => { if (event.target === event.currentTarget && event.newState === "open") onOpenChange(true); }}>
    {open && target && <CaptureSourcePicker roomName={roomName} title={title} switching={switching} nativeSources={pickerSources} systemPicker={channel.captureSystemPicker} browserSupported={browserSupported} cameraSupported={cameraSupported}
      settings={source => <>
        <ShareFailure error={share.error} onDismiss={share.clearError} />
        <ShareSettings share={settingsShare} id={`${id}-next`} source={source} />
      </>}
      settingsSummary={<QualitySummary value={quality} />}
      loadCameras={channel.cameraPreviews} initialCamera={currentCamera}
      currentNative={currentNative} currentBrowser={currentBrowser}
      initialTab={initialTab} selectionDisabled={disabled || pending.busy || pending.quality || pending.microphone || pending.encoding}
      initialAudio={pickerOptions.audio} initialRenderEndpointId={selectedNative?.renderEndpointId} initialExcludeAudio={selectedNative?.excludeAudio}
      initialShowCaptureBorder={pickerOptions.showCaptureBorder} initialShowCursor={pickerOptions.showCursor}
      onOptions={channel.setCaptureOptions}
      soundCarrier={share.soundCarrier}
      onConnectApp={connectApp && androidAppIntent("piik://app") ? () => { onClose(); connectApp(); } : undefined}
      onBrowser={() => start(() => startScreen(roomId, target), "browser")}
      onWatch={onWatch}
      onCamera={deviceId => start(() => startScreen(roomId, target, "camera", deviceId), `camera:${deviceId}`, t("host.device.camera"))}
      external={channel.externalScreenInputAvailable ? {
        steps: <ObsSteps input={obsInput} status={obsInput && <ObsState input={obsInput} />} />,
        status: obsPage.error ? <ChannelSettingsError error={obsPage.error} fallback="channel.error.externalInputFailed" showHelp={false} />
          : t("host.sourcePicker.externalHint"),
        ready: !!obsInput, onOpen: openObsPage, onLeave: leaveObsPage, onStart: onStartExternal,
      } : undefined}
      onNative={selection => start(() => startNativeScreen(roomId, target, selection), nativeCaptureTargetKey(selection.target), selection.target.title)}
      onPreview={channel.nativePreview} onRefresh={refreshSources} onCancel={onClose} />}
  </div>;
}
