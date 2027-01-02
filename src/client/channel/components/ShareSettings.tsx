import { useCallback, type ReactNode } from "react";
import { floorVideoCodecs, sendableBetterVideoCodecs } from "../../webrtc/video-codec";
import { RenderEndpointSelect, type SourceOptions } from "../../components/living/use-source-options";
import { Btn, SwitchItem } from "../../components/living/primitives";
import { AudioExclusionSelect } from "../../components/living/AudioExclusionSelect";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { useCopy } from "../../ui/copy";
import { SharingSettings, type SharingTab } from "../../components/living/SharingSettings";
import { AudioBitrateControl, QualityPresets, PicturePreferenceControl, PictureSettingsSummary, ResolutionControl, VideoRateControls, VideoCodecControl, EncodingExecutionControl } from "../../components/living/QualityPresets";
import { ShareMicrophoneSettings } from "../../components/living/ShareMicrophoneSettings";
import { QUALITY_PROFILES, matchingQualityProfileId, screenAudioBitrate, type QualityProfile } from "../../media/quality";
import { supportsSoftwareCaptureEncoding, type NativeCaptureRequest } from "../app-link";
import type { NativeCaptureSelection } from "../../native/capture-selection";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../types";
import type { ChannelPublication, WatchActivity } from "../protocol";
import { shareCodecAction } from "../../ui/error-presentation";
import type { NativeSources } from "./use-native-sources";

export type ScreenShare = Extract<ChannelPublication, { kind: "screen" }>;

/** What one share's controls wait on, read once from Session's pending set. */
export type SharePending = { source: boolean; busy: boolean; quality: boolean; microphone: boolean; encoding: boolean };

/** One share as its settings card and source picker read it. The control derives it once per render. */
export type ShareState = {
  channel: ChannelController; roomId: string;
  /** The share these controls act on: the running one, or the source picker's next one. */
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
  /** What came of the share's last operation, for whichever surface shows it now. */
  error?: string;
  run(operation: () => Promise<void>): void;
  clearError(): void;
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
    encodingExecution: codecMode === "auto" ? "auto" as const
      : (sharing ? channel.screenEncodingExecution(sharing.id) : undefined) ?? channel.encodingExecution,
    hardwareAvailable: sources.kind === "ready" && sources.strictEncoding === true && codecMode !== "auto"
      && (sources.hardwareEncodingCodecs?.includes(codecMode) ?? true),
    softwareAvailable: sources.kind === "ready" && supportsSoftwareCaptureEncoding(sources.softwareEncodingCodecs, codecMode, sources.strictEncoding),
  };
}

/**
 * A share's settings, laid out by SharingSettings: a running share's card and the source picker show the same ones.
 * A running share's changes are its operations; the next share's are the local choice.
 */
export function ShareSettings({ share, id, tab, source, connection }: {
  share: ShareState; id: string; tab?: SharingTab; source?: SourceOptions; connection?: ReactNode;
}) {
  const { t } = useCopy();
  const { channel, roomId, target, sharing, externalInput, selectedNative, captureRequest, pending, disabled, sources, refreshSources, run } = share;
  const { appConnected, startNativeScreen, sourceMicrophones } = channel;
  const { activeCodec, codecMode, screenQuality, quality, encodingExecution, hardwareAvailable, softwareAvailable } = share.encoding;
  const { busy, quality: qualityPending, microphone: microphonePending, encoding: encodingBusy } = pending;
  const qualityDisabled = disabled || busy || encodingBusy;
  const codecDisabled = qualityDisabled || qualityPending || !!captureRequest;
  const encoderLocked = sharing ? t("host.advanced.lockedWhileSharing") : undefined;
  const native = !externalInput && (sharing ? selectedNative?.current : source?.native);
  const canChooseExecution = sources.kind === "ready" && sources.codecs.length > 0 && (!!sharing || sources.sources.length > 0);
  const showExecution = native && source?.native !== false && codecMode !== "auto"
    && (sharing || sources.kind !== "ready" || !sources.windowsCaptureUnavailable)
    && (canChooseExecution || encodingExecution !== "auto");
  // Without the App's list, nothing can be said about what it supports.
  const listFailure = sources.kind === "failed" && sources.error === "capture_worker_executable_missing"
    ? "channel.error.captureWorkerExecutableMissing" : "host.sourcePicker.failed";
  const unlisted = !appConnected ? "channel.error.appDisconnected" : sources.kind === "loading" ? "host.sourcePicker.loading"
    : sources.kind === "failed" ? listFailure : undefined;
  const executionUnavailable = canChooseExecution ? undefined : t(unlisted ?? "channel.error.captureEncodingUnsupported");
  const strictUnavailable = !native ? undefined : sources.kind !== "ready" ? executionUnavailable
    : !sources.strictEncoding ? t("channel.error.strictEncodingUnsupported") : undefined;
  const formats = activeCodec?.formats ?? (native
    ? sources.kind === "ready" ? sources.codecs : []
    : [...floorVideoCodecs("h264"), ...sendableBetterVideoCodecs()]);
  const setQuality = (profile: QualityProfile) => {
    if (qualityDisabled) return;
    if (sharing) run(() => channel.setScreenQuality(sharing.id, profile));
    else channel.setQuality(profile);
  };
  const sourceAudio = sharing ? channel.sourceAudio(sharing.id) : undefined;
  const systemAudioActive = sourceAudio?.sourceAudioAvailable === true;
  const computerCarrier = selectedNative?.target.kind === "display" ? share.soundCarrier(selectedNative.target, selectedNative) : undefined;
  const canChoosePreference = sources.kind === "ready" && sources.videoAdaptation
    || !selectedNative?.current && (!appConnected || !!sharing);
  const microphone = sharing ? channel.sourceMicrophone(sharing.id) : undefined;
  const microphoneSettings = microphone?.requested ?? microphone;
  const sharingId = sharing?.id;
  const loadMicrophones = useCallback((signal?: AbortSignal) => sharingId ? sourceMicrophones(sharingId, signal) : Promise.resolve([]), [sharingId, sourceMicrophones]);
  const roomMicrophone = channel.state?.voice.some(voice => voice.sessionId === channel.sessionId && !voice.muted);
  const computerSound = !source && selectedNative?.current && selectedNative.target.kind === "display"
    && (sources.kind === "failed" || sources.kind === "ready" && sources.systemAudio);
  const audioBitrate = sourceAudio?.bitrate ?? screenAudioBitrate(quality.maxAudioBitrate);
  return <SharingSettings id={id} tab={tab} source={source}
    busy={qualityPending || microphonePending || encodingBusy} connection={connection}
    presets={<QualityPresets selected={matchingQualityProfileId(quality)} disabled={qualityDisabled} busy={qualityPending}
      onSelect={preset => setQuality({ ...QUALITY_PROFILES[preset], maxAudioBitrate: quality.maxAudioBitrate })} />}
    pictureSummary={<PictureSettingsSummary value={screenQuality?.applied ?? quality} />}
    picture={<>{canChoosePreference && <PicturePreferenceControl value={quality.degradationPreference} disabled={qualityDisabled || qualityPending}
      onChange={degradationPreference => setQuality({ ...quality, degradationPreference })} />}
      <ResolutionControl value={quality.resolution} disabled={qualityDisabled}
      onChange={resolution => setQuality({ ...quality, resolution })} />
      <VideoRateControls value={quality} disabled={qualityDisabled}
        onChange={next => setQuality({ ...quality, ...next })} />
      <VideoCodecControl value={codecMode} formats={formats} lockedReason={activeCodec?.editable ? undefined : encoderLocked}
        advancedUnavailableReason={strictUnavailable}
        unavailableReason={t(native ? unlisted ?? "channel.error.captureCodecUnsupported" : "channel.error.videoCodecUnsupported")}
        disabled={codecDisabled}
        onChange={mode => sharing ? run(shareCodecAction(mode, "change", () => channel.setScreenCodec(sharing.id, mode)))
          : channel.setVideoCodecMode(mode)} />
      {showExecution && <EncodingExecutionControl value={encodingExecution}
        lockedReason={sharing ? executionUnavailable ?? (channel.screenEncodingExecutionEditable(sharing.id) ? undefined : encoderLocked) : undefined}
        hardwareUnavailableReason={hardwareAvailable ? undefined : strictUnavailable ?? t("channel.error.captureEncodingUnsupported")}
        manualUnavailableReason={executionUnavailable} softwareAvailable={softwareAvailable}
        disabled={codecDisabled}
        onChange={execution => sharing ? run(() => channel.setScreenEncodingExecution(sharing.id, execution)) : channel.setEncodingExecution(execution)} />}</>}
    audio={sharing && sourceAudio ? <>
      <div className="lr-door-group lr-audio-settings">
        {sourceAudio.hasAudio && sourceAudio.available
          ? <AudioVolumeControl label="host.shareVolume" volume={sourceAudio.muted ? 0 : sourceAudio.level} disabled={sourceAudio.busy || pending.source}
            onVolume={level => run(() => channel.setSourceAudio(sharing.id, { level, muted: false }))} />
          : <small>{t(sourceAudio.hasAudio ? "host.shareVolume.unavailable" : "playback.noAudio")}</small>}
      </div>
      {target && computerSound && sources.kind === "failed" && <div className="lr-door-group lr-source-audio-settings">
        <p className="c3-settings-error" role="alert">{t(listFailure)}</p>
        <div className="c3-form-actions"><Btn icon="refresh" quiet size="compact" title="common.retry" cap="common.retry" onClick={refreshSources} /></div>
      </div>}
      {target && selectedNative && computerSound && sources.kind === "ready" &&
        <div className="lr-door-group lr-source-audio-settings">
          {sources.refresh === "workerMissing" && <p className="c3-settings-error" role="alert">{t("channel.error.captureWorkerExecutableMissing")}</p>}
          {computerCarrier ? <p role="status">{t("screen.computerSoundInUse", { title: computerCarrier })}</p> : <>
          <SwitchItem checked={systemAudioActive} label={t("host.sourcePicker.shareComputerSound")}
            disabled={disabled || busy || qualityPending || microphonePending || sharing.paused}
            onChange={audio => run(() => startNativeScreen(roomId, target, { ...selectedNative, audio }))} />
          {!selectedNative.excludeAudio && sources.renderEndpoints !== undefined && <RenderEndpointSelect devices={sources.renderEndpoints} value={selectedNative.renderEndpointId}
            busy={sources.refresh === "running"} failed={sources.refresh === "failed"} onRefresh={refreshSources}
            disabled={!selectedNative.audio || disabled || busy || qualityPending || microphonePending || sharing.paused}
            onChange={id => run(() => startNativeScreen(roomId, target, { ...selectedNative, audio: true, excludeAudio: undefined, renderEndpointId: id }))} />}
          {!selectedNative.renderEndpointId && sources.processAudioExclusion && <AudioExclusionSelect sources={sources.sources} value={selectedNative.excludeAudio}
            busy={sources.refresh === "running"} failed={sources.refresh === "failed" || sources.windowsCaptureUnavailable} onRefresh={refreshSources}
            disabled={!selectedNative.audio || disabled || busy || qualityPending || microphonePending || sharing.paused}
            onChange={excludeAudio => run(() => startNativeScreen(roomId, target, { ...selectedNative, audio: true, excludeAudio, renderEndpointId: undefined }))} />}
          </>}
        </div>}
      {microphone && microphoneSettings && <ShareMicrophoneSettings available={microphone.available}
        enabled={microphone.enabled} disabled={disabled || busy} busy={microphonePending} browser={microphone.browser}
        roomMicrophone={roomMicrophone} volume={microphoneSettings.volume} deviceId={microphoneSettings.deviceId}
        voiceProcessing={microphoneSettings.voiceProcessing} loadDevices={loadMicrophones}
        onVolume={volume => run(() => channel.setSourceMicrophone(sharing.id, { volume }))}
        onDevice={deviceId => run(() => channel.setSourceMicrophone(sharing.id, { deviceId }))}
        onVoiceProcessing={voiceProcessing => run(() => channel.setSourceMicrophone(sharing.id, { voiceProcessing }))} />}
    </> : undefined}
    audioQualitySummary={<span className="lr-sharing-picture-summary">{audioBitrate / 1000} kbps</span>}
    audioQuality={<AudioBitrateControl value={audioBitrate}
      disabled={disabled || busy || qualityPending}
      onChange={bitrate => {
        if (sharing) run(() => channel.setSourceAudio(sharing.id, { bitrate }));
        else setQuality({ ...quality, maxAudioBitrate: bitrate });
      }} />} />;
}
