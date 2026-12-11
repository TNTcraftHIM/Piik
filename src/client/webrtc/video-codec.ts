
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

export type WebrtcVideoProbeConfig = Pick<VideoConfiguration, "width" | "height" | "bitrate" | "framerate">;

type WebrtcVideoCapability = boolean | null;
export type WebrtcVideoCapabilityCache = Map<string, Promise<WebrtcVideoCapability> | WebrtcVideoCapability>;

function encodeConfiguration(codec: RTCRtpCodec, config: WebrtcVideoProbeConfig): VideoConfiguration {
  return {
    ...config,
    contentType: codec.sdpFmtpLine ? `${codec.mimeType}; ${codec.sdpFmtpLine}` : codec.mimeType,
  };
}

function encodeConfigurationKey(video: VideoConfiguration): string {
  return `${video.contentType}|${video.width}x${video.height}@${video.framerate}|${video.bitrate}`;
}

export function webrtcVideoEncodeSmooth(
  codec: RTCRtpCodec,
  config: WebrtcVideoProbeConfig,
  cache: WebrtcVideoCapabilityCache,
): Promise<WebrtcVideoCapability> {
  const capabilities = globalThis.navigator?.mediaCapabilities;
  if (typeof capabilities?.encodingInfo !== "function") return Promise.resolve(null);
  const video = encodeConfiguration(codec, config);
  const key = encodeConfigurationKey(video);
  const cached = cache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = (async () => {
    try {
      const info = await capabilities.encodingInfo({ type: "webrtc", video });
      // A smooth software encoder is eligible for live proof too.
      if (typeof info?.supported === "boolean" && typeof info.smooth === "boolean") return info.supported && info.smooth;
    } catch {
      // Older engines may implement MediaCapabilities without WebRTC queries.
    }
    return null;
  })().then(result => {
    if (cache.get(key) === pending) cache.set(key, result);
    return result;
  });
  cache.set(key, pending);
  return pending;
}

export function peekWebrtcVideoEncodeSmooth(
  codec: RTCRtpCodec,
  config: WebrtcVideoProbeConfig,
  cache: WebrtcVideoCapabilityCache,
): WebrtcVideoCapability | undefined {
  if (typeof globalThis.navigator?.mediaCapabilities?.encodingInfo !== "function") return null;
  const cached = cache.get(encodeConfigurationKey(encodeConfiguration(codec, config)));
  return cached instanceof Promise ? undefined : cached;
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
