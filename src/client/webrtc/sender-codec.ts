import { codecIdentity } from "../media/browser-encoding-stats";
import { matchesVideoCodec, type SenderVideoCodec } from "./video-codec";
import { waitForConnectionOperation } from "./connection-operation";

export type SenderCodecOutcome = "applied" | "unverified" | "not-negotiated" | "refused" | "unavailable";

/** Reports the sender's effective parameter. RTP output belongs to the existing media stats. */
export async function changeSenderCodec(sender: RTCRtpSender, family: SenderVideoCodec, signal: AbortSignal): Promise<SenderCodecOutcome> {
  let written = false;
  try {
    const params = sender.getParameters();
    const target = params.codecs.find(codec => matchesVideoCodec(codec, family));
    if (!target) return "not-negotiated";
    if (!params.encodings.length) return "unavailable";
    // Reapplying an unchanged codec can restart the encoder and stall the current picture.
    signal.throwIfAborted();
    const encodings = params.encodings as Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }>;
    const wanted = codecIdentity(target);
    if (encodings.every(layer => layer.codec && codecIdentity(layer.codec) === wanted)) return "applied";
    for (const encoding of encodings) encoding.codec = target;
    await waitForConnectionOperation(signal, () => sender.setParameters(params));
    // A completed write may need rollback even when its readback fails.
    written = true;
    const applied = sender.getParameters().encodings as Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }>;
    return applied.length === params.encodings.length && applied.every(encoding => encoding.codec && matchesVideoCodec(encoding.codec, family))
      ? "applied" : "unverified";
  } catch {
    return signal.aborted ? "unavailable" : written ? "unverified" : "refused";
  }
}
