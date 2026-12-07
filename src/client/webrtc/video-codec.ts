
export type BrowserVideoCodec = "h264" | "vp8";
export type BrowserVideoCodecMode = "vp8" | "auto" | "h264";

/** What a sender can be asked to encode: a floor family, or the better picture a viewer has to prove first. */
export type SenderVideoCodec = BrowserVideoCodec | "av1";

export interface BrowserVideoCodecPreference {
  primary: BrowserVideoCodec;
  vp8Fallback: boolean;
  /** The family is the page's choice and not the sharer's, so a viewer that shows it may be offered a better picture. */
  automatic: boolean;
}

export const VP8_ONLY_VIDEO_CODEC: BrowserVideoCodecPreference = {
  primary: "vp8",
  vp8Fallback: false,
  automatic: false,
};

export function automaticVideoCodecPreference(
  codec: BrowserVideoCodec,
): BrowserVideoCodecPreference {
  return { primary: codec, vp8Fallback: codec === "h264", automatic: true };
}

export function manualVideoCodecPreference(
  codec: BrowserVideoCodec,
): BrowserVideoCodecPreference {
  return { primary: codec, vp8Fallback: false, automatic: false };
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

export function switchableCodecPreferences(primary: BrowserVideoCodec) {
  const all = videoCapabilities();
  const first = all.filter(codec => matchesVideoCodec(codec, primary));
  if (!first.length) return;
  return [...first, ...all.filter(codec => matchesVideoCodec(codec, primary === "h264" ? "vp8" : "h264")),
    ...repairCodecs(all)];
}

/** A better picture's own sender: AV1 first, then what a floor negotiates, so the sender can return to a floor family in place. */
export function av1CodecPreferences(floor: BrowserVideoCodec) {
  const av1 = videoCapabilities().filter(codec => matchesVideoCodec(codec, "av1"));
  const floors = switchableCodecPreferences(floor);
  return av1.length && floors ? [...av1, ...floors] : undefined;
}

function videoCapabilities(): RTCRtpCodec[] {
  return RTCRtpSender.getCapabilities?.("video")?.codecs ?? [];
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
