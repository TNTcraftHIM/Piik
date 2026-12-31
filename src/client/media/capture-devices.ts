import { acquireUserMedia } from "./capture-stream";

export type CaptureDevice = { id: string; label: string };

/** Choose a camera format without cropping; sender constraints own later scaling. */
export function cameraCaptureConstraints(size: { width: number; height: number },
  frameRate: ConstrainDouble, deviceId = ""): MediaTrackConstraints & { resizeMode: ConstrainDOMString } {
  return {
    ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } }),
    resizeMode: { exact: "none" },
    width: { ideal: size.width }, height: { ideal: size.height },
    frameRate,
  };
}

// Enumeration never requests permission or opens a device. Device IDs remain
// local; the capture owner applies an explicit choice when permission is given.
export async function browserCaptureDevices(kind: MediaDeviceKind): Promise<CaptureDevice[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter(device => device.kind === kind && device.deviceId && device.deviceId !== "default" && device.deviceId !== "communications")
    .map(device => ({ id: device.deviceId, label: device.label }));
}

export const browserCameras = () => browserCaptureDevices("videoinput");
export const browserPlaybackDevices = () => browserCaptureDevices("audiooutput");

/** Some browsers expose audio device details only after microphone access. */
export async function refreshBrowserAudioDevices(
  load: (signal?: AbortSignal) => Promise<CaptureDevice[]>, signal: AbortSignal,
): Promise<CaptureDevice[]> {
  const devices = await load(signal);
  if (devices.some(device => device.label)) return devices;
  const stream = await acquireUserMedia({ audio: true }, signal);
  stream.getTracks().forEach(track => track.stop());
  signal.throwIfAborted();
  return load(signal);
}
