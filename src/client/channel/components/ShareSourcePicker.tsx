import { hasPeerTransport } from "../../webrtc/availability";
import type { RefObject } from "react";
import { CaptureSourcePicker } from "../../components/living/CaptureSourcePicker";
import type { NativeSourceList } from "../../components/living/NativeSourceList";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { QualitySummary } from "../../components/living/QualityPresets";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ObsState, ObsSteps } from "./ChannelExternalInput";
import { ShareSettings, type ShareState } from "./ShareSettings";

/**
 * The source picker of one share: a new share's, or a running share's next source. It owns the OBS page, whose
 * values OBS asks for while the page is shown; leaving the page without starting releases them.
 */
export function ShareSourcePicker({ share, id, anchor, panel, open, onOpenChange, returnFocus, roomName, title, switching, onStart, onStartExternal, onWatch, onClose }: {
  share: ShareState; id: string; anchor: RefObject<HTMLElement | null>; panel: RefObject<HTMLDivElement | null>;
  open: boolean; onOpenChange(open: boolean): void; returnFocus(): HTMLElement | null | undefined;
  roomName?: string; title: string; switching: boolean;
  onStart(operation: () => Promise<void>, onSuccess?: () => void, title?: string): void;
  /** Starts the OBS share before the picker closes, so that leaving the OBS page keeps its values. */
  onStartExternal(): void;
  onWatch(): void; onClose(): void;
}) {
  const { t } = useCopy();
  const { channel, roomId, target, sharing, obsInput, selectedNative, pending, disabled, sources, refreshSources } = share;
  const { startNativeScreen, startScreen } = channel;
  const panelRef = useAnchoredPopover(anchor, panel, { phoneSheet: "full", side: "viewport", maxHeight: 800, returnFocus });
  const browserSupported = hasPeerTransport() && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const cameraSupported = hasPeerTransport() && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
  const { codecMode, encodingExecution, softwareAvailable, quality } = share.encoding;
  const pickerSources: NativeSourceList = sources.kind === "ready" &&
    (!(codecMode === "auto" ? sources.codecs.length > 0 : sources.codecs.includes(codecMode)) || (encodingExecution === "software" && !softwareAvailable))
    ? { kind: "unsupported" } : sources;
  const currentCamera = sharing ? channel.streams.get(sharing.id)?.getVideoTracks()
    .find(track => track.readyState === "live")?.getSettings().deviceId : undefined;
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
      settings={switching ? undefined : source => <ShareSettings share={share} shown id={`${id}-next`} stacked source={source} />}
      settingsSummary={<QualitySummary value={quality} />}
      loadCameras={channel.cameraPreviews} initialCamera={currentCamera}
      initialTab="window" selectionDisabled={disabled || pending.busy || pending.quality || pending.microphone}
      initialAudio={pickerOptions.audio} initialRenderEndpointId={selectedNative?.renderEndpointId} initialExcludeAudio={selectedNative?.excludeAudio}
      initialShowCaptureBorder={pickerOptions.showCaptureBorder} initialShowCursor={pickerOptions.showCursor}
      onOptions={channel.setCaptureOptions}
      soundCarrier={share.soundCarrier}
      onBrowser={() => onStart(() => startScreen(roomId, target))}
      onWatch={onWatch}
      onCamera={deviceId => onStart(() => startScreen(roomId, target, "camera", deviceId), undefined, t("host.device.camera"))}
      external={channel.externalScreenInputAvailable ? {
        steps: <ObsSteps input={obsInput} status={obsInput && <ObsState input={obsInput} />} />,
        status: obsPage.error ? <ChannelSettingsError error={obsPage.error} fallback="channel.error.externalInputFailed" showHelp={false} />
          : t("host.sourcePicker.externalHint"),
        ready: !!obsInput, onOpen: openObsPage, onLeave: leaveObsPage, onStart: onStartExternal,
      } : undefined}
      onNative={selection => onStart(() => startNativeScreen(roomId, target, selection), undefined, selection.target.title)}
      onPreview={channel.nativePreview} onRefresh={refreshSources} onCancel={onClose} />}
  </div>;
}
