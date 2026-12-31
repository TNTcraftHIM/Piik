import { MAX_AUDIO_SEND_BITRATE, MIN_AUDIO_BITRATE } from "../../shared/core-limits";
import {
  DEFAULT_QUALITY_SETTINGS,
  MAX_AUDIO_BITRATE,
  qualityResolutionSchema,
  qualitySettingsSchema,
  type DegradationPreference,
  type QualityResolution,
  type QualitySettings,
  type VideoCeiling,
  type VideoSettings,
} from "../../shared/protocol";
import type { CopyKey } from "../ui/copy";
import { displayMediaOptions } from "./audio-capture";
import { debugOperation } from "../lib/debug";
import { debugTrack } from "../lib/debug-webrtc";
import { captureMetrics } from "../webrtc/stats";
import { applySenderCaptureConstraints, senderCaptureTrack } from "./sender-video-track";
import { cameraCaptureConstraints } from "./capture-devices";
import { acquireMediaStream, acquireUserMedia } from "./capture-stream";

export type {
  DegradationPreference,
  QualityResolution,
  QualitySettings,
  VideoCeiling,
  VideoSettings,
} from "../../shared/protocol";

export type QualityProfile = QualitySettings;
export type VideoSenderProfile = VideoCeiling & { degradationPreference?: DegradationPreference; displaySource?: boolean };

export function screenVideoCeiling(profile: VideoCeiling): VideoCeiling {
  return { resolution: profile.resolution, maxFramerate: profile.maxFramerate, maxBitrate: profile.maxBitrate };
}
export function screenVideoSettings(profile: QualityProfile, codec?: { strict?: boolean; primary: NonNullable<VideoSettings["strictCodec"]> }): VideoSettings {
  return { ceiling: screenVideoCeiling(profile), degradationPreference: profile.degradationPreference,
    ...(codec?.strict && { strictCodec: codec.primary }) };
}

const QUALITY_PREFERENCE_KEY = "piik:quality-preference:v1";

export function readPreferredQuality(): QualityProfile {
  try {
    const stored = window.localStorage.getItem(QUALITY_PREFERENCE_KEY);
    const result = qualitySettingsSchema.safeParse(stored ? JSON.parse(stored) : null);
    if (result.success && supportsCaptureProfile(result.data)) return result.data;
  } catch {
    // Optional storage must not prevent sharing with session settings.
  }
  return { ...DEFAULT_QUALITY_SETTINGS };
}

export function savePreferredQuality(profile: QualityProfile): void {
  try {
    window.localStorage.setItem(QUALITY_PREFERENCE_KEY, JSON.stringify(profile));
  } catch {
    // Saving a preference must not fail an applied choice.
  }
}

function captureScale({ resolution }: VideoCeiling, source?: MediaTrackSettings): number {
  return source?.width && source.height
    ? Math.max(1, source.width / resolution.width, source.height / resolution.height)
    : 1;
}

// WebRTC allocates the lower layer's target first. Fit LiveKit's half-size layer
// to the capture before pricing its pixels against the requested ceiling.
export function lowerLayerBitrate(profile: VideoCeiling, source?: MediaTrackSettings): number {
  const { width, height } = profile.resolution;
  const scale = captureScale(profile, source);
  const area = source?.width && source.height
    ? (source.width / scale / width) * (source.height / scale / height) : 1;
  return Math.min(profile.maxBitrate, Math.max(150_000, Math.floor(profile.maxBitrate * area / 4)));
}

const lowerLayerScale = (high: number) => 2 * high;

export function screenShareEncodings(profile: VideoCeiling, source: MediaTrackSettings | undefined,
  layered: boolean, forwarded = false): RTCRtpEncodingParameters[] {
  const scale = captureScale(profile, source);
  const high = { rid: layered ? "h" : "q", active: true, scaleResolutionDownBy: scale,
    maxBitrate: profile.maxBitrate, maxFramerate: profile.maxFramerate };
  return layered ? [{ ...high, rid: "q", scaleResolutionDownBy: lowerLayerScale(scale),
    maxBitrate: lowerLayerBitrate(profile, forwarded ? undefined : source) }, high] : [high];
}
export const STARTUP_VIDEO_PREFERENCE = "maintain-resolution";
export const STARTUP_VIDEO_ENCODED_FRAMES = 5;
export const MIN_VIDEO_FRAMERATE = 1;
export const MIN_VIDEO_BITRATE = 1;
// Shared request bounds. The active capture and encoder own actual output.
export const MAX_VIDEO_FRAMERATE = 240;
export const MAX_VIDEO_BITRATE = 240_000_000;

/** Encoders need both sides even. */
export function supportsCaptureResolution(size: QualityResolution): boolean {
  return qualityResolutionSchema.safeParse(size).success && size.width % 2 === 0 && size.height % 2 === 0;
}

export function supportsCaptureProfile(profile: QualityProfile): boolean {
  return qualitySettingsSchema.safeParse(profile).success && supportsCaptureResolution(profile.resolution) &&
    Number.isInteger(profile.maxFramerate) && profile.maxFramerate >= MIN_VIDEO_FRAMERATE &&
    profile.maxFramerate <= MAX_VIDEO_FRAMERATE &&
    profile.maxBitrate >= MIN_VIDEO_BITRATE && profile.maxBitrate <= MAX_VIDEO_BITRATE &&
    screenAudioBitrate(profile.maxAudioBitrate) <= MAX_AUDIO_SEND_BITRATE;
}

export const QUALITY_PROFILES = {
  "720p30": {
    resolution: { width: 1280, height: 720 },
    maxFramerate: 30,
    maxBitrate: 3_000_000,
    degradationPreference: "balanced",
    maxAudioBitrate: 128000,
  },
  "1080p30": DEFAULT_QUALITY_SETTINGS,
  "1080p60": {
    resolution: { width: 1920, height: 1080 },
    maxFramerate: 60,
    maxBitrate: 8_000_000,
    degradationPreference: "balanced",
    maxAudioBitrate: 128000,
  },
} as const satisfies Record<string, QualitySettings>;
export type QualityProfileId = keyof typeof QUALITY_PROFILES;

export const QUALITY_PROFILE_KEYS = {
  "720p30": "host.quality.720p30",
  "1080p30": "host.quality.1080p30",
  "1080p60": "host.quality.1080p60",
} as const satisfies Record<QualityProfileId, CopyKey>;

export const QUALITY_RESOLUTIONS = {
  "480p": { width: 854, height: 480 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
  "2160p": { width: 3840, height: 2160 },
} as const satisfies Record<string, QualityResolution>;

export function qualityResolutionEqual(left: QualityResolution, right: QualityResolution): boolean {
  return left.width === right.width && left.height === right.height;
}

export const DEGRADATION_PREFERENCE_KEYS = {
  "maintain-resolution": "host.advanced.preference.resolution",
  balanced: "host.advanced.preference.balanced",
  "maintain-framerate": "host.advanced.preference.framerate",
} as const satisfies Record<DegradationPreference, CopyKey>;

export const SCREEN_AUDIO_BITRATES = {
  saver: 64_000,
  music: 128_000,
  "very-high": 192_000,
} as const;
export type ScreenAudioPreset = keyof typeof SCREEN_AUDIO_BITRATES;
export const OPUS_RECEIVE_MAX_BITRATE = MAX_AUDIO_BITRATE;

/**
 * The content hint of a sender's video track, from the person's stored picture
 * preference. "detail" makes Chromium encode a display as screen content and
 * turns an explicit "balanced" into maintain-resolution, so only Clarity asks
 * for it. A screen publication retains this meaning across relay hops.
 */
export function screenContentHint(preference: DegradationPreference | undefined, isDisplay?: boolean): "detail" | "motion" {
  return isDisplay && preference === "maintain-resolution" ? "detail" : "motion";
}

export function needsStartupVideoProfile(profile: VideoSenderProfile): boolean {
  return profile.degradationPreference !== STARTUP_VIDEO_PREFERENCE;
}

export interface VideoSenderParameterValues {
  maxBitrate: number | null;
  maxFramerate: number | null;
  scaleResolutionDownBy: number | null;
  degradationPreference: RTCDegradationPreference | null;
  scalabilityMode: string | null;
}

export interface VideoSenderParameterReadback {
  requested: VideoSenderParameterValues;
  applied: VideoSenderParameterValues;
  mismatches: Array<keyof VideoSenderParameterValues>;
}

export function screenAudioBitrate(
  bitrate: number | undefined,
): number {
  return bitrate ?? DEFAULT_QUALITY_SETTINGS.maxAudioBitrate;
}

/** Only dimensions and frame rate constrain the capture device. */
export function sameCaptureCeiling(left: VideoCeiling, right: VideoCeiling): boolean {
  return qualityResolutionEqual(left.resolution, right.resolution) && left.maxFramerate === right.maxFramerate;
}

export function videoQualitySettingsEqual(
  left: VideoSenderProfile,
  right: VideoSenderProfile,
): boolean {
  return (
    sameCaptureCeiling(left, right) &&
    left.maxBitrate === right.maxBitrate &&
    left.degradationPreference === right.degradationPreference &&
    left.displaySource === right.displaySource
  );
}

export function matchingQualityProfileId(
  settings: QualitySettings,
): QualityProfileId | null {
  for (const id of Object.keys(QUALITY_PROFILES) as QualityProfileId[]) {
    const profile = QUALITY_PROFILES[id];
    if (
      sameCaptureCeiling(settings, profile) &&
      settings.maxBitrate === profile.maxBitrate &&
      settings.degradationPreference === profile.degradationPreference
    ) {
      return id;
    }
  }
  return null;
}

function captureConstraints(profile: VideoCeiling): MediaTrackConstraints {
  const resolution = profile.resolution;
  return {
    // A ceiling must not ask the Browser to fill both axes by cropping a source.
    width: { max: resolution.width },
    height: { max: resolution.height },
    frameRate: {
      ideal: profile.maxFramerate,
      max: profile.maxFramerate,
    },
  };
}

export function diagnosticCaptureSettings(track: MediaStreamTrack | undefined) {
  try { return track ? captureMetrics(track) : null; }
  catch { return null; }
}

export async function captureDisplay(profile: QualityProfile, signal?: AbortSignal, excludeSystemAudio = false): Promise<MediaStream> {
  const complete = debugOperation("capture", "display", { requested: captureConstraints(profile) });
  let stream: MediaStream;
  try {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("getDisplayMedia unavailable");
    stream = await acquireMediaStream(() => navigator.mediaDevices.getDisplayMedia(displayMediaOptions({
      ...captureConstraints(profile),
    }, excludeSystemAudio ? "exclude" : "include")), signal);
  } catch (error) {
    // Firefox and Safari report the person's Cancel as the refusal itself. Only Chromium also names other denials,
    // by a policy or by the system.
    if (error instanceof DOMException && error.name === "NotAllowedError" && !/^Permission denied(?! by user$)/.test(error.message)) {
      complete("cancelled", {}, error);
      throw new DOMException("Capture cancelled", "AbortError");
    }
    complete(signal?.aborted || error instanceof DOMException && error.name === "AbortError" ? "cancelled" : "failed", {}, error);
    throw error;
  }

  for (const audioTrack of stream.getAudioTracks()) {
    audioTrack.contentHint = "music";
  }
  const video = stream.getVideoTracks()[0];
  complete("applied", { audio: stream.getAudioTracks().length > 0, trackId: video?.id, settings: diagnosticCaptureSettings(video) });
  for (const track of stream.getTracks()) {
    debugTrack(track, { event: "started" });
    for (const event of ["mute", "unmute", "ended"]) track.addEventListener(event, () => debugTrack(track, { event }));
  }
  return stream;
}

export type BrowserCaptureSource = "browser" | "camera";

export async function captureBrowserSource(profile: QualityProfile, source: BrowserCaptureSource, deviceId = "", signal?: AbortSignal, excludeSystemAudio = false): Promise<MediaStream> {
  if (source !== "camera") return captureDisplay(profile, signal, excludeSystemAudio);
  const video = cameraCaptureConstraints(profile.resolution, { ideal: profile.maxFramerate, max: profile.maxFramerate }, deviceId);
  const complete = debugOperation("capture", "camera", { requested: video });
  try {
    const stream = await acquireUserMedia({ audio: false, video }, signal);
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState === "ended") {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error("Camera capture produced no live video track");
    }
    track.contentHint = "motion";
    complete("applied", { trackId: track.id, settings: diagnosticCaptureSettings(track) });
    return stream;
  } catch (error) {
    complete(signal?.aborted || error instanceof DOMException && error.name === "AbortError" ? "cancelled" : "failed", {}, error);
    throw error;
  }
}

export async function applyCaptureProfile(
  stream: MediaStream,
  profile: QualityProfile,
  previous?: VideoCeiling,
): Promise<void> {
  const videoTrack = stream.getVideoTracks()[0];
  if (!videoTrack) {
    throw new Error("capture stream has no video track");
  }
  if (!previous || !sameCaptureCeiling(previous, profile)) await applyVideoCaptureProfile(videoTrack, profile);
}

export async function applyVideoCaptureProfile(
  track: MediaStreamTrack,
  profile: VideoSenderProfile,
): Promise<void> {
  if (!videoTrackOwnsCaptureConstraints(track)) {
    return;
  }
  const complete = debugOperation("quality", "capture", { requested: captureConstraints(profile), trackId: track.id });
  try {
    await applySenderCaptureConstraints(track, captureConstraints(profile));
    complete("applied", { trackId: track.id });
    debugTrack(track, { event: "profile-applied" });
  } catch (error) {
    complete("failed", { trackId: track.id }, error);
    throw error;
  }
}

function videoTrackOwnsCaptureConstraints(track: MediaStreamTrack): boolean {
  track = senderCaptureTrack(track);
  const capabilities = track.getCapabilities?.();
  return !capabilities ||
    "width" in capabilities ||
    "height" in capabilities ||
    "frameRate" in capabilities;
}

/** A capture's tracks are about to be paused, or have resumed. A paused track shows black, so a preview that is to keep
 *  the last picture must stop before. */
export const mediaPauseChange = "piik-media-pause-change";
export const mediaPaused = (stream: MediaStream): boolean => stream.getVideoTracks()[0]?.enabled === false;
export function setMediaPaused(stream: MediaStream, paused: boolean): void {
  if (!stream.getVideoTracks()[0]) return;
  const tracks = stream.getTracks().filter(track => track.enabled === paused);
  if (!tracks.length) return;
  const announce = () => stream.dispatchEvent(new CustomEvent<boolean>(mediaPauseChange, { detail: paused }));
  if (paused) announce();
  for (const track of tracks) {
    track.enabled = !paused;
    debugTrack(track, { event: "pause", paused });
  }
  if (!paused) announce();
}

function readVideoSenderParameters(
  parameters: RTCRtpSendParameters,
  includeAppliedScalabilityMode: boolean,
  encodingIndex = 0,
): VideoSenderParameterValues {
  const encoding = parameters.encodings[encodingIndex];
  const scalabilityMode = (
    encoding as
      | (RTCRtpEncodingParameters & { scalabilityMode?: unknown })
      | undefined
  )?.scalabilityMode;
  return {
    maxBitrate: encoding?.maxBitrate ?? null,
    maxFramerate: encoding?.maxFramerate ?? null,
    scaleResolutionDownBy: encoding?.scaleResolutionDownBy ?? null,
    degradationPreference: parameters.degradationPreference ?? null,
    scalabilityMode:
      includeAppliedScalabilityMode &&
      parameters.encodings.length === 1 &&
      typeof scalabilityMode === "string" &&
      /^[A-Za-z0-9_-]+$/.test(scalabilityMode)
        ? scalabilityMode
        : null,
  };
}

function senderParameterReadback(
  requested: VideoSenderParameterValues,
  applied: VideoSenderParameterValues,
): VideoSenderParameterReadback {
  const mismatches = (
    Object.keys(requested) as Array<keyof VideoSenderParameterValues>
  ).filter((key) => !sameParameter(key, requested[key], applied[key]));
  return { requested, applied, mismatches };
}

function sameParameter(
  key: keyof VideoSenderParameterValues,
  requested: number | string | null,
  applied: number | string | null,
): boolean {
  if (key === "scalabilityMode" && requested === null) {
    return true;
  }
  if (typeof requested === "number" && typeof applied === "number") {
    return key === "scaleResolutionDownBy"
      ? Math.abs(requested - applied) < 0.01
      : requested === applied;
  }
  return requested === applied;
}

/** Scale the input of this sender, which can already be smaller than the selected source. */
export function senderCaptureScale(profile: VideoCeiling, track: MediaStreamTrack | null): number {
  return track && videoTrackOwnsCaptureConstraints(track)
    ? captureScale(profile, senderCaptureTrack(track).getSettings?.()) : 1;
}

export async function configureVideoSender(
  sender: RTCRtpSender,
  profile: VideoSenderProfile,
  carrierScale?: number,
  startup = false,
  capture: MediaStreamTrack | null = sender.track,
): Promise<VideoSenderParameterReadback> {
  // The carrier keeps its own transport hint. Otherwise the stored preference
  // owns the hint, so a live edit and its rollback both restore it.
  if (carrierScale === undefined && sender.track) {
    const hint = screenContentHint(profile.degradationPreference, profile.displaySource);
    sender.track.contentHint = hint;
    senderCaptureTrack(sender.track).contentHint = hint;
  }
  const current = sender.getParameters();
  const parameters: RTCRtpSendParameters = {
    ...current,
    encodings: current.encodings.length ? current.encodings.map(layer => ({ ...layer })) : [{}],
  };
  // Pinned LiveKit orders simulcast encodings by increasing spatial resolution.
  const encodingIndex = parameters.encodings.length - 1;
  const encoding = parameters.encodings[encodingIndex]!;
  encoding.maxBitrate = profile.maxBitrate;
  if (parameters.encodings.length === 2) {
    parameters.encodings[0]!.maxBitrate = lowerLayerBitrate(profile, capture?.getSettings?.());
  }
  // The producer owns picture cadence. A second limit on its synthetic clock
  // can discard ticks and strand already-encoded frames when delivery is uneven.
  for (const layer of parameters.encodings) {
    if (carrierScale === undefined) layer.maxFramerate = profile.maxFramerate;
    else delete layer.maxFramerate;
  }
  // A clamped readback must not redefine the half-size layer on the next resize.
  const scale = carrierScale ?? senderCaptureScale(profile, sender.track);
  encoding.scaleResolutionDownBy = scale;
  if (parameters.encodings.length === 2) parameters.encodings[0]!.scaleResolutionDownBy = lowerLayerScale(scale);
  // The carrier transports already-adapted frames. Native FPS adaptation on
  // that clock would discard them a second time and repeatedly break the queue.
  // Start-up holds resolution for the first frames without touching the hint.
  if (carrierScale !== undefined) parameters.degradationPreference = "maintain-framerate";
  else if (startup) parameters.degradationPreference = STARTUP_VIDEO_PREFERENCE;
  else if (profile.degradationPreference !== undefined) parameters.degradationPreference = profile.degradationPreference;
  else delete parameters.degradationPreference;

  const requestedLayers = parameters.encodings.map((_, index) => readVideoSenderParameters(parameters, false, index));
  // Confirming another video section revisits the live sender. Even an identical
  // write can interrupt its picture. Check every layer against the negotiated state.
  const changed = current.degradationPreference !== parameters.degradationPreference ||
    parameters.encodings.some((layer, index) => {
      const previous = current.encodings[index];
      return !previous || layer.maxBitrate !== previous.maxBitrate || layer.maxFramerate !== previous.maxFramerate ||
        layer.scaleResolutionDownBy !== previous.scaleResolutionDownBy;
    });
  if (changed) await sender.setParameters(parameters);
  const applied = changed ? sender.getParameters() : current;
  const readbacks = requestedLayers.map((requested, index) =>
    senderParameterReadback(requested, readVideoSenderParameters(applied, true, index)));
  return { ...readbacks[encodingIndex]!, mismatches: [...new Set(readbacks.flatMap(value => value.mismatches))] };
}

export function audioSenderCeiling(current: RTCRtpSendParameters, requestedMaxBitrate: number): number {
  // Some Browsers accept setParameters above the negotiated Opus receive limit.
  // Keep that limit on this sender, never on the shared capture or sibling edges.
  let ceiling = Math.min(requestedMaxBitrate, MAX_AUDIO_SEND_BITRATE);
  for (const codec of current.codecs ?? []) {
    if (codec.mimeType.toLowerCase() !== "audio/opus") continue;
    let receiveLimit: number | undefined;
    let playbackRate = 48_000;
    let channels = 1;
    for (const parameter of (codec.sdpFmtpLine ?? "").split(";")) {
      const [name, value] = parameter.trim().split("=");
      const key = name?.trim().toLowerCase();
      const number = Number(value);
      if (key === "stereo") channels = value?.trim() === "1" ? 2 : 1;
      if (key === "maxplaybackrate" && Number.isInteger(number) && number >= 8_000 && number <= 48_000) {
        playbackRate = number;
      }
      // RFC 7587 ignores out-of-range receive preferences.
      if (key === "maxaveragebitrate" && Number.isInteger(number) && number >= MIN_AUDIO_BITRATE && number <= MAX_AUDIO_BITRATE) {
        receiveLimit = Math.min(receiveLimit ?? MAX_AUDIO_BITRATE, number);
      }
    }
    // Match libwebrtc's default when the peer omits a valid explicit ceiling;
    // omission must not let setParameters override the default with a higher rate.
    const defaultBitrate = (playbackRate <= 8_000 ? 12_000 : playbackRate <= 16_000 ? 20_000 : 32_000) * channels;
    ceiling = Math.min(ceiling, receiveLimit ?? defaultBitrate);
  }
  return ceiling;
}

export async function configureAudioSender(
  sender: RTCRtpSender,
  requestedMaxBitrate: number,
): Promise<void> {
  const current = sender.getParameters();
  const parameters = {
    ...current,
    encodings: current.encodings.map((encoding) => ({ ...encoding })),
  };
  if (parameters.encodings.length === 0) {
    parameters.encodings = [{}];
  }
  parameters.encodings[0]!.maxBitrate = audioSenderCeiling(current, requestedMaxBitrate);
  await sender.setParameters(parameters);
}
