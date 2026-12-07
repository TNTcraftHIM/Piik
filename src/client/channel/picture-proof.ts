import { observeDecodedFrameProof } from "../media/decoded-frame-proof";
import { decodedVideoFrameSamples } from "../webrtc/stats";

export interface PictureAttempt {
  flowId: string;
  streamId: string;
  exchangeId: string;
}

// The pair is supplied by the authenticated Signal envelope. The current Output
// supplies the expected tuple and checks its live source instance before commit.
export function samePictureAttempt(expected: PictureAttempt, receipt: PictureAttempt): boolean {
  return expected.flowId === receipt.flowId && expected.streamId === receipt.streamId
    && expected.exchangeId === receipt.exchangeId;
}

// ChannelMedia owns the receiver and ChannelVideo owns the composited-frame
// callback. Both callbacks must belong to this exact MediaStream until cleanup.
export function observePicture(
  receiver: RTCRtpReceiver, mid: string, format: { mimeType: string; payloadType: number },
  owns: () => boolean, presented: () => void,
) {
  let stopped = false;
  let decoded = false;
  let composited = false;
  function finish() {
    if (!stopped && decoded && composited && owns()) {
      stopped = true;
      presented();
    }
  }
  const stopStats = observeDecodedFrameProof({
    // Let the caller install the pending binding before the first async poll.
    owns: () => !stopped && owns(),
    requireProgress: true,
    readFramesDecoded: async () => decodedVideoFrameSamples(await receiver.getStats(),
      { trackIdentifier: receiver.track.id }, { mid, mimeType: format.mimeType, payloadType: format.payloadType }),
    onProof: () => {
      decoded = true;
      finish();
      return true;
    },
  });
  return {
    composited() {
      composited = true;
      finish();
    },
    stop() {
      stopped = true;
      stopStats();
    },
  };
}
