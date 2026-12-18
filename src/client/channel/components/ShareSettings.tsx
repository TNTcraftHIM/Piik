import { useCallback, type ReactNode } from "react";
import { floorVideoCodecs, sendableBetterVideoCodecs } from "../../webrtc/video-codec";
import { RenderEndpointSelect, type SourceOptions } from "../../components/living/use-source-options";
import { SwitchItem } from "../../components/living/primitives";
import { LiveAudioExclusion } from "../../components/living/AudioExclusionSelect";
import { useCopy } from "../../ui/copy";
import { SharingSettings } from "../../components/living/SharingSettings";
import { AudioBitrateControl, QualityPresets, PicturePreferenceControl, PictureSettingsSummary, ResolutionControl, VideoRateControls, VideoCodecControl, EncodingExecutionControl } from "../../components/living/QualityPresets";
import { ShareMicrophoneSettings } from "../../components/living/ShareMicrophoneSettings";
import { QUALITY_PROFILES, VIDEO_CAPTURE_LIMITS, matchingQualityProfileId, screenAudioBitrate, type QualityProfile } from "../../media/quality";
import { supportsSoftwareCaptureEncoding, type NativeCaptureRequest } from "../app-link";
import type { NativeCaptureSelection } from "../../native/capture-selection";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../types";
import type { ChannelPublication, WatchActivity } from "../protocol";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction, type SettingsAction } from "../../ui/use-settings-action";
import type { NativeSources } from "./use-native-sources";

export type ScreenShare = Extract<ChannelPublication, { kind: "screen" }>;

/** What one share's controls wait on, read once from Session's pending set. */
export type SharePending = { source: boolean; busy: boolean; quality: boolean; microphone: boolean; encoding: boolean };

/** One share as its row, settings card and source picker read it. The control derives it once per render. */
export type ShareState = {
  channel: ChannelController; roomId: string;
  /** The share these controls act on: the row's own, or the source picker's next one. */
  target: SourceTarget | null;
  sharing?: ScreenShare; watching?: WatchActivity;
  /** OBS's input on the source picker's OBS page, and the same input once its share has started. */
  obsInput?: ReturnType<ChannelController["externalInput"]>; externalInput?: ReturnType<ChannelController["externalInput"]>;
  selectedNative?: ReturnType<ChannelController["nativeCaptureSelection"]>; captureRequest?: NativeCaptureRequest;
  pending: SharePending; disabled: boolean;
  sources: NativeSources; refreshSources(): void;
  encoding: ShareEncoding;
  /** The running share that already carries this computer sound, named for the person. */
  soundCarrier(source: NativeCaptureSelection["target"], options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">): string | undefined;
};

export function sharePending(channel: ChannelController, roomId: string, target: SourceTarget | null, sharing?: ScreenShare): SharePending {
  const source = !!target && channel.pending.has(sourceActionKey(roomId, target));
  const id = sharing?.id;
  return {
    source, busy: source || !!id && channel.pending.has(`source-audio:${id}`),
    quality: !!id && channel.pending.has(`quality:${id}`),
    microphone: !!id && channel.pending.has(`source-microphone:${id}`),
    encoding: !!id && channel.pending.has(`codec:${id}`),
  };
}

export type ShareEncoding = ReturnType<typeof shareEncoding>;

/** The picture and encoder a share uses: a running share's own, else the next share's choice. */
export function shareEncoding(channel: ChannelController, sharing: ScreenShare | undefined, sources: NativeSources) {
  const activeCodec = sharing ? channel.screenCodec(sharing.id) : undefined;
  const codecMode = activeCodec?.mode ?? channel.videoCodecMode;
  const screenQuality = sharing ? channel.screenQuality(sharing.id) : undefined;
  return {
    activeCodec, codecMode, screenQuality, quality: screenQuality?.requested ?? channel.quality,
    encodingExecution: (sharing ? channel.screenEncodingExecution(sharing.id) : undefined) ?? channel.encodingExecution,
    softwareAvailable: sources.kind === "ready" && supportsSoftwareCaptureEncoding(sources.softwareEncodingCodecs, codecMode),
  };
}

/**
 * A share's settings, laid out by SharingSettings: a running share's card and the source picker's next share show the same ones.
 * A running share's changes go through its card's action; the next share's are the local choice.
 */
export function ShareSettings({ share, run, shown, id, stacked, source, connection }: {
  share: ShareState; shown: boolean; id: string; stacked?: boolean; source?: SourceOptions; connection?: ReactNode;
  /** The running share's card action; the source picker's next share has none. */
  run?: SettingsAction;
}) {
  const { t } = useCopy();
  const { channel, roomId, target, sharing, externalInput, selectedNative, captureRequest, pending, disabled, sources, refreshSources } = share;
  const { appConnected, nativeSources, startNativeScreen, sourceMicrophones } = channel;
  const { activeCodec, codecMode, screenQuality, quality, encodingExecution, softwareAvailable } = share.encoding;
  const { busy, quality: qualityPending, microphone: microphonePending, encoding: encodingBusy } = pending;
  const microphoneAction = useSettingsAction(shown, sharing?.id);
  const encoderLocked = sharing ? t("host.advanced.lockedWhileSharing") : undefined;
  const canChooseExecution = sources.kind === "ready" && sources.codecs.length > 0
    && (sharing ? !!selectedNative?.current && !externalInput : sources.sources.length > 0 && !externalInput);
  const showExecution = canChooseExecution || encodingExecution !== "auto" && !externalInput && (!sharing || selectedNative?.current);
  const executionUnavailable = canChooseExecution ? undefined
    : t(!appConnected ? "channel.error.appDisconnected" : sources.kind === "loading"
      ? "host.sourcePicker.loading" : "channel.error.captureEncodingUnsupported");
  /** A running share's change goes through its card's action; the next share's is the local choice. */
  const change = sharing && run ? { sharing, run } : undefined;
  const setQuality = (profile: QualityProfile) => {
    if (disabled) return;
    if (change) void change.run(() => channel.setScreenQuality(change.sharing.id, profile));
    else channel.setQuality(profile);
  };
  const sourceAudio = sharing ? channel.sourceAudio(sharing.id) : undefined;
  const systemAudioActive = sourceAudio?.sourceAudioAvailable === true;
  const computerCarrier = shown && selectedNative?.target.kind === "display" ? share.soundCarrier(selectedNative.target, selectedNative) : undefined;
  const canChoosePreference = sources.kind === "ready" && sources.videoAdaptation
    || !selectedNative?.current && (!appConnected || !!sharing);
  const microphone = sharing ? channel.sourceMicrophone(sharing.id) : undefined;
  const microphoneSettings = microphone?.requested ?? microphone;
  const loadAudioApplications = useCallback(async (signal: AbortSignal) => (await nativeSources(signal)).sources, [nativeSources]);
  const sharingId = sharing?.id;
  const loadMicrophones = useCallback((signal?: AbortSignal) => sharingId ? sourceMicrophones(sharingId, signal) : Promise.resolve([]), [sharingId, sourceMicrophones]);
  const roomMicrophone = channel.state?.voice.some(voice => voice.sessionId === channel.sessionId && !voice.muted);
  const canAdjustComputerSound = selectedNative?.current && selectedNative.target.kind === "display" && sources.kind === "ready" && sources.systemAudio;
  const audioBitrate = sourceAudio?.bitrate ?? screenAudioBitrate(quality.maxAudioBitrate);
  return <SharingSettings id={id} open={shown} stacked={stacked} source={source}
    busy={qualityPending || microphonePending || encodingBusy} connection={connection}
    presets={shown ? <QualityPresets selected={matchingQualityProfileId(quality)} disabled={disabled || busy} busy={qualityPending}
      onSelect={preset => setQuality({ ...QUALITY_PROFILES[preset], maxAudioBitrate: quality.maxAudioBitrate })} /> : null}
    pictureSummary={shown ? <PictureSettingsSummary value={screenQuality?.applied ?? quality} /> : undefined}
    picture={shown ? <>{canChoosePreference && <PicturePreferenceControl value={quality.degradationPreference} disabled={disabled || busy || qualityPending}
      onChange={degradationPreference => setQuality({ ...quality, degradationPreference })} />}
      <ResolutionControl value={quality.resolution} limits={VIDEO_CAPTURE_LIMITS} disabled={disabled || busy}
      onChange={resolution => setQuality({ ...quality, resolution })} />
      <VideoRateControls value={quality} limits={VIDEO_CAPTURE_LIMITS} disabled={disabled || busy}
        onChange={next => setQuality({ ...quality, ...next })} />
      <VideoCodecControl value={codecMode} lockedReason={activeCodec?.editable ? undefined : encoderLocked}
        unavailableReason={t(sources.kind === "loading" ? "host.sourcePicker.loading"
          : selectedNative?.current ? "channel.error.captureCodecUnsupported" : "channel.error.videoCodecUnsupported")}
        formats={activeCodec?.formats ?? [...floorVideoCodecs("h264"), ...sendableBetterVideoCodecs(), ...(sources.kind === "ready" ? sources.codecs : [])]}
        disabled={disabled || busy || !!captureRequest || encodingBusy}
        onChange={mode => change ? void change.run(() => channel.setScreenCodec(change.sharing.id, mode)) : channel.setVideoCodecMode(mode)} />
      {showExecution && <EncodingExecutionControl value={encodingExecution}
        lockedReason={sharing ? executionUnavailable ?? (channel.screenEncodingExecutionEditable(sharing.id) ? undefined : encoderLocked) : undefined}
        manualUnavailableReason={executionUnavailable} softwareAvailable={softwareAvailable}
        disabled={disabled || busy || !!captureRequest || encodingBusy}
        onChange={execution => change ? void change.run(() => channel.setScreenEncodingExecution(change.sharing.id, execution)) : channel.setEncodingExecution(execution)} />}</> : undefined}
    audio={shown && sharing && (target && canAdjustComputerSound || microphone && microphoneSettings || microphoneAction.error) ? <>
      {change && target && selectedNative && canAdjustComputerSound && sources.kind === "ready" &&
        <div className="lr-door-group lr-source-audio-settings">
          {computerCarrier ? <p role="status">{t("screen.computerSoundInUse", { title: computerCarrier })}</p> : <>
          <SwitchItem checked={systemAudioActive} label={t("host.sourcePicker.shareComputerSound")}
            disabled={disabled || busy || qualityPending || microphonePending || sharing.paused}
            onChange={audio => { void change.run(() => startNativeScreen(roomId, target, { ...selectedNative, audio })); }} />
          {!selectedNative.excludeAudio && sources.renderEndpoints !== undefined && <RenderEndpointSelect onRefresh={refreshSources} devices={sources.renderEndpoints} value={selectedNative.renderEndpointId}
            disabled={!selectedNative.audio || disabled || busy || qualityPending || microphonePending || sharing.paused}
            onChange={id => { void change.run(() => startNativeScreen(roomId, target, { ...selectedNative, audio: true, excludeAudio: undefined, renderEndpointId: id })); }} />}
          {!selectedNative.renderEndpointId && sources.processAudioExclusion && <LiveAudioExclusion initialSources={sources.sources} load={loadAudioApplications} value={selectedNative.excludeAudio}
            disabled={!selectedNative.audio || disabled || busy || qualityPending || microphonePending || sharing.paused}
            onChange={excludeAudio => { void change.run(() => startNativeScreen(roomId, target, { ...selectedNative, audio: true, excludeAudio, renderEndpointId: undefined })); }} />}
          </>}
        </div>}
      {microphone && microphoneSettings && <ShareMicrophoneSettings available={microphone.available}
        canDisable={microphone.canDisable}
        enabled={microphone.enabled} disabled={disabled || busy} busy={microphonePending} browser={microphone.browser}
        roomMicrophone={roomMicrophone} volume={microphoneSettings.volume} deviceId={microphoneSettings.deviceId}
        voiceProcessing={microphoneSettings.voiceProcessing} loadDevices={loadMicrophones}
        onEnabled={enabled => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { enabled })); }}
        onVolume={volume => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { volume })); }}
        onDevice={deviceId => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { deviceId })); }}
        onVoiceProcessing={voiceProcessing => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { voiceProcessing })); }} />}
      <ChannelSettingsError error={microphoneAction.error} />
    </> : undefined}
    audioQualitySummary={shown ? <span className="lr-sharing-picture-summary">{audioBitrate / 1000} kbps</span> : undefined}
    audioQuality={shown ? <AudioBitrateControl value={audioBitrate}
      disabled={disabled || busy || qualityPending}
      onChange={bitrate => {
        if (change) void change.run(() => channel.setSourceAudio(change.sharing.id, { bitrate }));
        else setQuality({ ...quality, maxAudioBitrate: bitrate });
      }} /> : undefined} />;
}
