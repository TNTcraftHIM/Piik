import { createContext } from "react";

type SpeakerMode = "pinned" | "editing";
export type OverlayMode = "panel" | "panel-pinned" | SpeakerMode;
export function isSpeakerOverlay(mode?: OverlayMode): mode is SpeakerMode {
  return mode === "editing" || mode === "pinned";
}
export function isRoomToolPinned(mode?: OverlayMode) {
  return mode === "panel-pinned" || mode === "pinned";
}
export const VoiceOverlay = createContext<{
  target: HTMLElement;
  mode: SpeakerMode;
} | null>(null);

declare global {
  interface Window {
    piikVoiceOverlay?: boolean;
    piikSetVoiceOverlay?: { (mode: OverlayMode, opacity: number): boolean; readonly supportedModes?: readonly OverlayMode[] };
  }
}
