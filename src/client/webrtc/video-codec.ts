
export type BrowserVideoCodec = "h264" | "vp8";
/** The sharer's format: Auto, a floor family, or a better picture tried for each viewer that can show it. */
export type BrowserVideoCodecMode = "auto" | BrowserVideoCodec | BetterVideoCodec;

/**
 * The better pictures a floor's viewer may be offered, in the order they are tried. A Browser lists H265 for sending
 * where it has an encoder for it, which in Chromium is the hardware's, and its AV1 encoder is software: the
 * cheaper one to send comes first.
 */
export const BETTER_VIDEO_CODECS = ["h265", "av1"] as const;
export type BetterVideoCodec = typeof BETTER_VIDEO_CODECS[number];

/** What a sender can be asked to encode: a floor family, or a better picture a viewer has to prove first. */
export type SenderVideoCodec = BrowserVideoCodec | BetterVideoCodec;

export interface BrowserVideoCodecPreference {
  primary: BrowserVideoCodec;
  vp8Fallback: boolean;
  /** Auto: the family is the page's choice and not the sharer's, and a better picture returns to it under load. */
  automatic: boolean;
  /** The better pictures a viewer that shows the floor may be offered, in the order they are tried. */
  better: readonly BetterVideoCodec[];
}

export const VP8_ONLY_VIDEO_CODEC: BrowserVideoCodecPreference = {
  primary: "vp8",
  vp8Fallback: false,
  automatic: false,
  better: [],
};

/** The floor the page picked, with the better pictures the mode tries: Auto every family, a chosen format only itself. */
export function automaticVideoCodecPreference(
  codec: BrowserVideoCodec,
  mode: "auto" | BetterVideoCodec = "auto",
): BrowserVideoCodecPreference {
  return { primary: codec, vp8Fallback: codec === "h264", automatic: mode === "auto", better: mode === "auto" ? BETTER_VIDEO_CODECS : [mode] };
}

export function manualVideoCodecPreference(
  codec: BrowserVideoCodec,
): BrowserVideoCodecPreference {
  return { primary: codec, vp8Fallback: false, automatic: false, better: [] };
}

export function isBetterVideoCodec(mode: string): mode is BetterVideoCodec {
  return (BETTER_VIDEO_CODECS as readonly string[]).includes(mode);
}

/** H264 and VP8 name the floor; Auto and a better format leave the floor to the page. */
export function pagePicksFloor(mode: BrowserVideoCodecMode): mode is "auto" | BetterVideoCodec {
  return mode === "auto" || isBetterVideoCodec(mode);
}

/** The better formats this Browser can send, in the order they are tried. */
export function sendableBetterVideoCodecs(): BetterVideoCodec[] {
  const all = videoCapabilities();
  return BETTER_VIDEO_CODECS.filter(family => all.some(codec => matchesVideoCodec(codec, family)));
}

const REPAIR_CODEC_MIME_TYPES = new Set([
  "video/rtx",
  "video/red",
  "video/ulpfec",
  "video/flexfec-03",
]);

export function matchesVideoCodec(codec: RTCRtpCodec, family: SenderVideoCodec): boolean {
  return codec.mimeType.toLowerCase() === "video/" + family
    && (family !== "h264" || /(?:^|;)\s*packetization-mode=1(?:;|$)/i.test(codec.sdpFmtpLine ?? ""));
}

/** A floor's families in the order its sender prefers them: the chosen one, then the other. */
export function floorVideoCodecs(primary: BrowserVideoCodec): [BrowserVideoCodec, BrowserVideoCodec] {
  return [primary, primary === "h264" ? "vp8" : "h264"];
}

export function switchableCodecPreferences(primary: BrowserVideoCodec) {
  const all = videoCapabilities();
  const [first, second] = floorVideoCodecs(primary).map(family => all.filter(codec => matchesVideoCodec(codec, family)));
  if (!first.length) return;
  return [...first, ...second, ...repairCodecs(all)];
}

/** A better picture's own sender: its family first, then what a floor negotiates, so the sender can return to a floor family in place. */
export function betterCodecPreferences(floor: BrowserVideoCodec, family: BetterVideoCodec) {
  const better = videoCapabilities().filter(codec => matchesVideoCodec(codec, family));
  const floors = switchableCodecPreferences(floor);
  return better.length && floors ? [...better, ...floors] : undefined;
}

/** A supply's own section: its family alone, fixed for as long as it is declared. */
export function supplyCodecPreferences(family: BetterVideoCodec) {
  const all = videoCapabilities();
  const better = all.filter(codec => matchesVideoCodec(codec, family));
  return better.length ? [...better, ...repairCodecs(all)] : undefined;
}

/** The formats among these that carry a better picture, of whichever family. */
export function betterVideoFormats<Format extends RTCRtpCodec>(codecs: readonly Format[]): Format[] {
  return codecs.filter(codec => BETTER_VIDEO_CODECS.some(family => matchesVideoCodec(codec, family)));
}

export interface WebrtcVideoProbeConfig {
  width?: number;
  height?: number;
  bitrate?: number;
  framerate?: number;
}

const DEFAULT_WEBRTC_VIDEO_PROBE = {
  width: 1920,
  height: 1080,
  bitrate: 5_000_000,
  framerate: 30,
} as const;

interface CachedWebrtcCapability {
  promise: Promise<boolean | null>;
  settled?: boolean | null;
}

const MAX_MEDIA_CAPABILITY_CACHE_ENTRIES = 64;

const mediaCapabilityCache = new WeakMap<object, Map<string, CachedWebrtcCapability>>();

function normalizedVideoProbe(
  codec: Pick<RTCRtpCodec, "mimeType" | "sdpFmtpLine">,
  config?: WebrtcVideoProbeConfig,
): VideoConfiguration {
  const positiveInt = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
  const positiveNum = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
  return {
    contentType: codec.sdpFmtpLine ? `${codec.mimeType}; ${codec.sdpFmtpLine}` : codec.mimeType,
    width: positiveInt(config?.width, DEFAULT_WEBRTC_VIDEO_PROBE.width),
    height: positiveInt(config?.height, DEFAULT_WEBRTC_VIDEO_PROBE.height),
    bitrate: positiveInt(config?.bitrate, DEFAULT_WEBRTC_VIDEO_PROBE.bitrate),
    framerate: positiveNum(config?.framerate, DEFAULT_WEBRTC_VIDEO_PROBE.framerate),
  };
}

function capabilityCacheKey(direction: "encode" | "decode", video: VideoConfiguration): string {
  const bucket = (value: number, step: number) => Math.max(step, Math.round(value / step) * step);
  const width = bucket(video.width, 64);
  const height = bucket(video.height, 64);
  const framerate = bucket(video.framerate, 5);
  const bitrate = bucket(video.bitrate, 250_000);
  return `${direction}|${video.contentType}|${width}x${height}@${framerate}|${bitrate}`;
}

function cachedWebrtcVideoCapability(
  direction: "encode" | "decode",
  codec: Pick<RTCRtpCodec, "mimeType" | "sdpFmtpLine">,
  config?: WebrtcVideoProbeConfig,
): CachedWebrtcCapability | null {
  const capabilities = typeof navigator !== "undefined" ? navigator.mediaCapabilities : undefined;
  const method = direction === "encode" ? capabilities?.encodingInfo : capabilities?.decodingInfo;
  if (!capabilities || typeof method !== "function") return null;
  const video = normalizedVideoProbe(codec, config);
  const key = capabilityCacheKey(direction, video);
  let entries = mediaCapabilityCache.get(method);
  if (!entries) {
    entries = new Map();
    mediaCapabilityCache.set(method, entries);
  }
  let entry = entries.get(key);
  if (!entry) {
    const record: CachedWebrtcCapability = { promise: Promise.resolve(null) };
    record.promise = (async () => {
      let result: boolean | null = null;
      try {
        const info = direction === "encode"
          ? await capabilities.encodingInfo({ type: "webrtc", video })
          : await capabilities.decodingInfo({ type: "webrtc", video });
        if (direction === "decode") {
          if (info && typeof info.supported === "boolean" && typeof info.smooth === "boolean") {
            // Smooth software decoders such as dav1d report powerEfficient: false while
            // still decoding smoothly; require supported && smooth for playback admission.
            result = info.supported && info.smooth;
          }
        } else if (info && typeof info.supported === "boolean" && typeof info.powerEfficient === "boolean") {
          result = info.supported && info.powerEfficient && (typeof info.smooth !== "boolean" || info.smooth);
        }
      } catch {
        result = null;
      }
      record.settled = result;
      return result;
    })();
    if (entries.size >= MAX_MEDIA_CAPABILITY_CACHE_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(key, record);
    entry = record;
  }
  return entry;
}

/**
 * Pre-flight WebRTC hardware-efficiency probe via MediaCapabilities (`type: "webrtc"`).
 * Returns `true` when supported and power-efficient, `false` when explicitly unsupported
 * or not power-efficient, and `null` when MediaCapabilities WebRTC is unavailable.
 */
export function webrtcVideoEncodeEfficient(
  codec: Pick<RTCRtpCodec, "mimeType" | "sdpFmtpLine">,
  config?: WebrtcVideoProbeConfig,
): Promise<boolean | null> {
  return cachedWebrtcVideoCapability("encode", codec, config)?.promise ?? Promise.resolve(null);
}

/**
 * Synchronous peek for cached WebRTC encode efficiency: returns `undefined` while
 * an active probe is still settling, or `null` when MediaCapabilities is unavailable.
 */
export function peekWebrtcVideoEncodeEfficient(
  codec: Pick<RTCRtpCodec, "mimeType" | "sdpFmtpLine">,
  config?: WebrtcVideoProbeConfig,
): boolean | null | undefined {
  const entry = cachedWebrtcVideoCapability("encode", codec, config);
  return entry ? entry.settled : null;
}

/**
 * Pre-flight WebRTC decode smoothness probe via MediaCapabilities (`type: "webrtc"`).
 * Returns `true` when supported and smooth (including smooth software decoders such as dav1d),
 * `false` when explicitly unsupported or unsmooth, and `null` when unavailable.
 */
export function webrtcVideoDecodeSmooth(
  codec: Pick<RTCRtpCodec, "mimeType" | "sdpFmtpLine">,
  config?: WebrtcVideoProbeConfig,
): Promise<boolean | null> {
  return cachedWebrtcVideoCapability("decode", codec, config)?.promise ?? Promise.resolve(null);
}

// The settings render where WebRTC is unavailable too, and list nothing to send there.
function videoCapabilities(): RTCRtpCodec[] {
  return typeof RTCRtpSender === "undefined" ? [] : RTCRtpSender.getCapabilities?.("video")?.codecs ?? [];
}

function vp8Codecs(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  return codecs.filter(
    ({ mimeType }) => mimeType.toLowerCase() === "video/vp8",
  );
}

function h264ModeOneCodecs(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  return codecs.filter(({ mimeType, sdpFmtpLine }) => {
    if (mimeType.toLowerCase() !== "video/h264") {
      return false;
    }
    return (
      !sdpFmtpLine ||
      /(?:^|;)\s*packetization-mode=1(?:;|$)/i.test(sdpFmtpLine)
    );
  });
}

export function supportsH264Receive(): boolean {
  return typeof RTCRtpReceiver !== "undefined" &&
    h264ModeOneCodecs(RTCRtpReceiver.getCapabilities?.("video")?.codecs ?? []).length > 0;
}

function repairCodecs(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  return codecs.filter(({ mimeType }) =>
    REPAIR_CODEC_MIME_TYPES.has(mimeType.toLowerCase()),
  );
}

function applyCodecs(
  transceiver: RTCRtpTransceiver,
  codecs: RTCRtpCodec[],
): boolean {
  if (typeof transceiver.setCodecPreferences !== "function") {
    return false;
  }
  try {
    transceiver.setCodecPreferences(codecs);
    return true;
  } catch {
    return false;
  }
}

export function applyVideoCodecPreference(
  transceiver: RTCRtpTransceiver,
  preference: BrowserVideoCodecPreference,
): boolean {
  const codecs = videoCapabilities();
  const vp8 = vp8Codecs(codecs);
  if (
    (preference.primary === "vp8" || preference.vp8Fallback) &&
    vp8.length === 0
  ) {
    return false;
  }
  const h264 =
    preference.primary === "h264" ? h264ModeOneCodecs(codecs) : [];
  if (preference.primary === "h264" && h264.length === 0) {
    return false;
  }
  return applyCodecs(transceiver, [
    ...h264,
    ...(preference.primary === "vp8" || preference.vp8Fallback ? vp8 : []),
    ...repairCodecs(codecs),
  ]);
}

/** Drop feedback for codecs excluded from the offer.
 * Firefox can retain it after setCodecPreferences (Mozilla bug 1909443),
 * making the offer unparseable in Chromium.
 */
export function normalizeVideoOfferSdp(sdp: string): string {
  let payloads: Set<number> | null = null;
  let changed = false;
  const lines = sdp.split(/\r?\n/).filter(line => {
    if (line.startsWith("m=")) {
      const fields = line.trim().split(/\s+/);
      payloads = fields[0] === "m=video" && fields.length >= 4
        ? new Set(fields.slice(3).map(Number)) : null;
    }
    const attribute = /^a=(?:fmtp|rtcp-fb):(\d+)(?:\s|$)/.exec(line);
    if (payloads && attribute && !payloads.has(Number(attribute[1]))) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? lines.join(sdp.includes("\r\n") ? "\r\n" : "\n") : sdp;
}

// Pooled outputs replace the carrier payload without copying RTP orientation.
export function withoutVideoOrientation(sdp: string): string {
  return sdp.replace(/^a=extmap:[^\s]+[ \t]+(?:urn:ietf:params:rtp-hdrext:encrypt[ \t]+)?urn:3gpp:video-orientation(?:[ \t][^\r\n]*)?\r?(?:\n|$)/gm, "");
}
