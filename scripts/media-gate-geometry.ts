import { captureFramerateCeiling } from "../src/client/media/quality";

export function parseVideoGateSize(value: string) {
  const match = /^(\d+)x(\d+)$/.exec(value);
  const size = { width: Number(match?.[1]), height: Number(match?.[2]) };
  if (captureFramerateCeiling(size) < 30) {
    throw new Error("Video size must be WIDTHxHEIGHT within current 30 fps capture limits");
  }
  return size;
}
