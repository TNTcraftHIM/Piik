// On-screen chat is one choice for this browser: every room, picture and voice window reads it here.
import { useSyncExternalStore } from "react";
import { readRoomPreferences, saveRoomPreferences, subscribeRoomPreferences, type RoomPreferences } from "./room-preferences";

type ChatOverlay = { enabled: boolean } & RoomPreferences["overlayAppearance"];

const read = (): ChatOverlay => ({ enabled: readRoomPreferences("overlayEnabled"), ...readRoomPreferences("overlayAppearance") });
let current = read();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function commit(next: ChatOverlay): void {
  current = next;
  listeners.forEach(listener => listener());
}
subscribeRoomPreferences(() => commit(read()));

export const chatOverlay = (): ChatOverlay => current;
export const useChatOverlay = (): ChatOverlay => useSyncExternalStore(subscribe, chatOverlay);

export function setChatOverlay(patch: Partial<ChatOverlay>): void {
  commit({ ...current, ...patch });
  const { enabled: overlayEnabled, ...overlayAppearance } = current;
  saveRoomPreferences({ overlayEnabled, overlayAppearance });
}
