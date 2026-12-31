import { supportsCaptureResolution } from "../src/client/media/quality";

export function parseVideoGateSize(value: string) {
  const match = /^(\d+)x(\d+)$/.exec(value);
  const size = { width: Number(match?.[1]), height: Number(match?.[2]) };
  if (!supportsCaptureResolution(size)) {
    throw new Error("Video size must be WIDTHxHEIGHT with even sides");
  }
  return size;
}
