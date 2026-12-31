import { debugEvent } from "../lib/debug";
import { STARTUP_VIDEO_PREFERENCE } from "../media/quality";
import { cloneSenderVideoTrack, stopSenderVideoTrack } from "../media/sender-video-track";
import { waitForConnectionOperation } from "./connection-operation";
import { addRemoteIceCandidate } from "./remote-ice-candidate";
import {
  lockedCodecPreferences,
  normalizeVideoOfferSdp,
  type BrowserVideoCodec,
  type SenderVideoCodec,
} from "./video-codec";

/**
 * Auto proves one actual encode; it does not rate or benchmark the source.
 * `contentHint` is the hint the share's sender will use, so the probe encodes
 * the same screen-content or motion configuration.
 */
export async function preferredVideoCodecForTrack(track: MediaStreamTrack, signal: AbortSignal, contentHint?: string): Promise<BrowserVideoCodec> {
  try {
    await verifyManualVideoCodec(track, "h264", signal, contentHint);
    return "h264";
  } catch (error) {
    if (signal.aborted) throw error;
    debugEvent("webrtc", "auto-encode-probe-fallback", { attempted: "h264", selected: "vp8" });
    return "vp8";
  }
}

// A quiet screen may provide only a few frames before the deadline. Use the
// live sender's startup preference until this disposable sender proves one.
async function prepareProbeSender(sender: RTCRtpSender): Promise<boolean> {
  try {
    const parameters = sender.getParameters();
    if (parameters.degradationPreference === STARTUP_VIDEO_PREFERENCE) return true;
    parameters.degradationPreference = STARTUP_VIDEO_PREFERENCE;
    await sender.setParameters(parameters);
    return true;
  } catch {
    return false;
  }
}

/** Only an actual encode of the requested family confirms the choice. The probe has no fallback. */
export async function verifyManualVideoCodec(
  track: MediaStreamTrack, mode: SenderVideoCodec, signal: AbortSignal, contentHint?: string,
): Promise<void> {
  let clone: MediaStreamTrack | undefined;
  const connections: RTCPeerConnection[] = [];
  const open = () => {
    const connection = new RTCPeerConnection({ iceServers: [] });
    connections.push(connection);
    return connection;
  };
  let poll: ReturnType<typeof setTimeout> | undefined;
  // Check the lifetime before starting each step, including after an empty ICE flush.
  const probe = new AbortController();
  const stop = (error: unknown) => probe.abort(error);
  const wait = <T>(operation: () => Promise<T>) => waitForConnectionOperation(probe.signal, operation);
  const cancelled = new DOMException("Codec selection cancelled", "AbortError");
  const abort = () => stop(cancelled);
  const deadline = setTimeout(() => stop(new Error("Codec probe timed out")), 4000);
  signal.addEventListener("abort", abort, { once: true });
  // One local exchange. Gather in parallel with SDP, keeping early candidates
  // on their own side until the opposite description has been applied.
  const forward = (from: RTCPeerConnection, to: RTCPeerConnection) => {
    const pending: RTCIceCandidate[] = [];
    let ready = false;
    from.onicecandidate = ({ candidate }) => {
      if (!candidate || !from.onicecandidate || probe.signal.aborted) return;
      if (!ready) pending.push(candidate);
      else void addRemoteIceCandidate(to, candidate).catch(stop);
    };
    return async () => {
      // Candidates and the empty-string end marker can arrive during a write.
      // Iterate the live queue until the last early candidate has settled.
      for (const candidate of pending) await wait(() => addRemoteIceCandidate(to, candidate));
      pending.length = 0;
      ready = true;
    };
  };
  const live = () => track.readyState !== "ended";
  try {
    if (signal.aborted) throw cancelled;
    if (!live()) throw new Error("Codec probe input ended");
    // Even a short probe can shrink the shared display capture after its sender closes.
    clone = cloneSenderVideoTrack(track, contentHint ?? track.contentHint, () => stop(new Error("Codec probe input ended")));
    const sender = open(), receiver = open();
    const transceiver = sender.addTransceiver(clone, { direction: "sendonly" });
    const capabilities = typeof RTCRtpSender !== "undefined" && RTCRtpSender.getCapabilities?.("video");
    if (!capabilities || !capabilities.codecs.length) throw new Error("Codec capabilities unavailable");
    const codecs = lockedCodecPreferences(mode, capabilities.codecs);
    if (!codecs) throw new Error("video_codec_unsupported");
    transceiver.setCodecPreferences(codecs);
    // A browser may reject this preference before negotiation and still encode.
    const prepared = await wait(() => prepareProbeSender(transceiver.sender));
    if (!prepared && !probe.signal.aborted) debugEvent("webrtc", "codec-probe-preference-unavailable");
    const flushReceiver = forward(sender, receiver), flushSender = forward(receiver, sender);
    const offer = await wait(() => sender.createOffer());
    await wait(() => sender.setLocalDescription(offer));
    await wait(() => receiver.setRemoteDescription({ type: "offer", sdp: normalizeVideoOfferSdp(offer.sdp!) }));
    await flushReceiver();
    const answer = await wait(() => receiver.createAnswer());
    await wait(() => receiver.setLocalDescription(answer));
    await wait(() => sender.setRemoteDescription(answer));
    await flushSender();
    while (live()) {
      const stats = await wait(() => transceiver.sender.getStats());
      let encoded = false, unresolved = false;
      stats.forEach(record => {
        if (record.type !== "outbound-rtp" || (record.kind ?? record.mediaType) !== "video" || !(record.framesEncoded > 0)) return;
        const mime = stats.get(record.codecId)?.mimeType?.toLowerCase();
        if (!mime) unresolved = true;
        else if (mime !== "video/" + mode) throw new Error("capture_codec_not_negotiated");
        else encoded = true;
      });
      if (encoded && !unresolved && live() && !probe.signal.aborted) return;
      await wait(() => new Promise<void>(resolve => { poll = setTimeout(resolve, 100); }));
    }
    throw new Error("Codec probe input ended");
  } catch (error) {
    if (signal.aborted) throw cancelled;
    if (error instanceof Error && (error.message === "video_codec_unsupported" || error.message === "capture_codec_not_negotiated")) throw error;
    throw new Error("capture_unavailable", { cause: error });
  } finally {
    clearTimeout(deadline); clearTimeout(poll);
    signal.removeEventListener("abort", abort);
    for (const connection of connections) connection.onicecandidate = null;
    for (const connection of connections) connection.close();
    if (clone) stopSenderVideoTrack(clone);
  }
}
