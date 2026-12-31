type SpeakerMode = "pinned" | "editing";
export type OverlayMode = "panel" | "panel-pinned" | SpeakerMode;
export function isSpeakerOverlay(mode?: OverlayMode): mode is SpeakerMode {
  return mode === "editing" || mode === "pinned";
}
export function isRoomToolPinned(mode?: OverlayMode) {
  return mode === "panel-pinned" || mode === "pinned";
}

declare global {
  interface Window {
    piikVoiceOverlay?: boolean;
    /** Injected into a room window the App composes per pixel: the page then owns what stays opaque. */
    piikVoiceOverlayTransparency?: "per-pixel";
    piikSetVoiceOverlay?: { (mode: OverlayMode, opacity: number): boolean; readonly supportedModes?: readonly OverlayMode[] };
  }
}
