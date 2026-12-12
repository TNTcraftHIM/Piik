import type { NativeCaptureTarget } from "./wire";

export interface NativeCaptureSelection {
  target: NativeCaptureTarget;
  audio: boolean;
  showCaptureBorder: boolean;
  showCursor?: boolean;
  excludeAudio?: NativeCaptureTarget;
  renderEndpointId?: string;
}

export function nativeCaptureTargetKey(target: NativeCaptureTarget): string {
  return target.kind === "window"
    ? `window:${target.sourceId}:${target.pid}:${target.creationTime}`
    : `${target.kind}:${target.sourceId}`;
}

export function audioApplicationKey(target: NativeCaptureTarget): string {
  return target.kind === "window" ? target.audioGroup ?? `${target.pid}:${target.creationTime}` : "";
}

export function audioApplications(sources: NativeCaptureTarget[]): NativeCaptureTarget[] {
  return [...new Map(sources.filter(target => target.kind === "window")
    .map(target => [audioApplicationKey(target), target])).values()];
}
