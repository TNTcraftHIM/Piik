import { matchesVideoCodec, type BrowserVideoCodec } from "./video-codec";
import { waitForConnectionOperation } from "./connection-operation";

export type SenderCodecOutcome = "applied" | "not-negotiated" | "refused" | "unavailable";

/** Reports the sender's effective parameter. RTP output belongs to the existing media stats. */
export async function changeSenderCodec(sender: RTCRtpSender, family: BrowserVideoCodec, signal: AbortSignal): Promise<SenderCodecOutcome> {
  try {
    const params = sender.getParameters();
    const target = params.codecs.find(codec => matchesVideoCodec(codec, family));
    if (!target) return "not-negotiated";
    if (!params.encodings.length) return "unavailable";
    for (const encoding of params.encodings) Object.assign(encoding, { codec: target });
    await waitForConnectionOperation(signal, () => sender.setParameters(params));
    const applied = sender.getParameters().encodings as Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }>;
    return applied.length === params.encodings.length && applied.every(encoding => encoding.codec && matchesVideoCodec(encoding.codec, family))
      ? "applied" : "refused";
  } catch {
    return signal.aborted ? "unavailable" : "refused";
  }
}
