
export type BrowserVideoCodec = "h264" | "vp8";
/** Auto uses H.264, or VP8 where it cannot. A manual choice locks the sender to its family. */
export type BrowserVideoCodecMode = "auto" | SenderVideoCodec;

/** Formats a person can choose beyond the compatible ones, in the order the settings list them. */
export const BETTER_VIDEO_CODECS = ["h265", "av1"] as const;
export type BetterVideoCodec = typeof BETTER_VIDEO_CODECS[number];

/** Formats the Browser can be asked to send. */
export type SenderVideoCodec = BrowserVideoCodec | BetterVideoCodec;

/** What people read, wherever a format is named. */
export const VIDEO_CODEC_NAMES: Record<SenderVideoCodec, string> = { h264: "H.264", vp8: "VP8", av1: "AV1", h265: "HEVC" };

export interface BrowserVideoCodecPreference {
  primary: SenderVideoCodec;
  /** Only the selected family and RTP repair formats may be offered. */
  strict?: boolean;
  vp8Fallback: boolean;
}

export const VP8_ONLY_VIDEO_CODEC: BrowserVideoCodecPreference = {
  primary: "vp8",
  vp8Fallback: false,
};

export function automaticVideoCodecPreference(codec: BrowserVideoCodec): BrowserVideoCodecPreference {
  return { primary: codec, vp8Fallback: codec === "h264" };
}

export function manualVideoCodecPreference(codec: SenderVideoCodec): BrowserVideoCodecPreference {
  return { primary: codec, strict: true, vp8Fallback: false };
}

export function isBetterVideoCodec(mode: string): mode is BetterVideoCodec {
  return (BETTER_VIDEO_CODECS as readonly string[]).includes(mode);
}

/** Manual formats in the order shown in the picker. */
export function sendableBetterVideoCodecs(): BetterVideoCodec[] {
  const all = videoCapabilities();
  return BETTER_VIDEO_CODECS.filter(family => all.some(codec => matchesVideoCodec(codec, family)));
}

/** A manual advanced choice must be available before offering browser capture as a fallback. */
export function canRequestBrowserCodec(mode: BrowserVideoCodecMode): boolean {
  return !isBetterVideoCodec(mode) || sendableBetterVideoCodecs().includes(mode);
}

const REPAIR_CODEC_MIME_TYPES = new Set([
  "video/rtx",
  "video/red",
  "video/ulpfec",
  "video/flexfec-03",
]);

export function fmtpParameters(value = ""): string[] {
  return value.split(";").map(part => part.trim().toLowerCase()).filter(Boolean);
}

export function h264ModeOne(value?: string): boolean {
  return fmtpParameters(value).includes("packetization-mode=1");
}

export function matchesVideoCodec(codec: RTCRtpCodec, family: SenderVideoCodec): boolean {
  return codec.mimeType.toLowerCase() === "video/" + family
    && (family !== "h264" || h264ModeOne(codec.sdpFmtpLine));
}

/** A floor's families in the order its sender prefers them: the chosen one, then the other. */
export function floorVideoCodecs(primary: BrowserVideoCodec): [BrowserVideoCodec, BrowserVideoCodec] {
  return [primary, primary === "h264" ? "vp8" : "h264"];
}

export function switchableCodecPreferences(primary: SenderVideoCodec) {
  const all = videoCapabilities();
  const formats = (family: SenderVideoCodec) => all.filter(codec => matchesVideoCodec(codec, family));
  const first = formats(primary);
  if (!first.length) return;
  const alternatives = [...floorVideoCodecs("h264"), ...BETTER_VIDEO_CODECS].filter(family => family !== primary);
  return [...first, ...alternatives.flatMap(formats), ...repairCodecs(all)];
}

/** A fixed offer also accepts legacy H264 capabilities without FMTP. */
function fixedCodecs(all: RTCRtpCodec[], family: SenderVideoCodec, vp8Fallback: boolean) {
  const primary = family === "h264" ? h264ModeOneCodecs(all) : all.filter(codec => matchesVideoCodec(codec, family));
  if (!primary.length) return;
  if (vp8Fallback && family !== "vp8") {
    const vp8 = all.filter(codec => matchesVideoCodec(codec, "vp8"));
    if (!vp8.length) return;
    primary.push(...vp8);
  }
  return [...primary, ...repairCodecs(all)];
}

export function lockedCodecPreferences(family: SenderVideoCodec, codecs = videoCapabilities()) {
  return fixedCodecs(codecs, family, false);
}

/** The formats among these that carry a better picture, of whichever family. */
export function betterVideoFormats<Format extends RTCRtpCodec>(codecs: readonly Format[]): Format[] {
  return codecs.filter(codec => BETTER_VIDEO_CODECS.some(family => matchesVideoCodec(codec, family)));
}

// The settings render where WebRTC is unavailable too, and list nothing to send there.
function videoCapabilities(): RTCRtpCodec[] {
  return typeof RTCRtpSender === "undefined" ? [] : RTCRtpSender.getCapabilities?.("video")?.codecs ?? [];
}

function h264ModeOneCodecs(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  return codecs.filter(({ mimeType, sdpFmtpLine }) => mimeType.toLowerCase() === "video/h264"
    && (!sdpFmtpLine || h264ModeOne(sdpFmtpLine)));
}

function receiveCapabilities(): RTCRtpCodec[] {
  return typeof RTCRtpReceiver === "undefined" ? [] : RTCRtpReceiver.getCapabilities?.("video")?.codecs ?? [];
}

export function supportsH264Receive(): boolean {
  return h264ModeOneCodecs(receiveCapabilities()).length > 0;
}

/** An absent capability list or repair payloads alone cannot establish incompatibility. */
export function cannotReceiveVideoCodec(family: SenderVideoCodec): boolean {
  const all = receiveCapabilities();
  return all.some(codec => !REPAIR_CODEC_MIME_TYPES.has(codec.mimeType.toLowerCase()))
    && !lockedCodecPreferences(family, all);
}

function repairCodecs(codecs: readonly RTCRtpCodec[]): RTCRtpCodec[] {
  return codecs.filter(({ mimeType }) =>
    REPAIR_CODEC_MIME_TYPES.has(mimeType.toLowerCase()),
  );
}

/** The formats actually offered also constrain the sender's encoding pool. */
export function applyVideoCodecPreference(
  transceiver: RTCRtpTransceiver,
  preference: BrowserVideoCodecPreference,
): RTCRtpCodec[] | undefined {
  const codecs = fixedCodecs(videoCapabilities(), preference.primary, !preference.strict && preference.vp8Fallback);
  if (!codecs || typeof transceiver.setCodecPreferences !== "function") return;
  try {
    transceiver.setCodecPreferences(codecs);
    return codecs;
  } catch {
    return;
  }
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
