type VideoSample = Pick<RTCOutboundRtpStreamStats,
  "frameWidth" | "frameHeight" | "qualityLimitationResolutionChanges" | "framesEncoded" | "qpSum">;

function counter(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

// After the caller checks stream identity and time, check both size and counter.
// The counter can reveal a downscale and return, but it can also stay at zero during a resize.
export function intervalMeanQp(before: VideoSample, after: VideoSample): number | null {
  const { frameWidth, frameHeight, qualityLimitationResolutionChanges: changes } = after;
  if (!counter(frameWidth) || !frameWidth || frameWidth !== before.frameWidth ||
      !counter(frameHeight) || !frameHeight || frameHeight !== before.frameHeight ||
      (changes !== undefined && !counter(changes)) || changes !== before.qualityLimitationResolutionChanges ||
      !counter(before.qpSum) || !counter(after.qpSum) || after.qpSum < before.qpSum ||
      !counter(before.framesEncoded) || !counter(after.framesEncoded) || after.framesEncoded <= before.framesEncoded) {
    return null;
  }
  return (after.qpSum - before.qpSum) / (after.framesEncoded - before.framesEncoded);
}
