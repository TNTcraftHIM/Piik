import { useCallback, useEffect, useState } from "react";
import { roomAddress, roomHash } from "./navigation";

/** Admission removes invite from the address bar; only this page's memory retains it. */
export function useClientNavigationTarget(roomId: string) {
  const [enteredURL, setEnteredURL] = useState(() => clientNavigationTarget(location.href));
  useEffect(() => {
    const changed = () => setEnteredURL(clientNavigationTarget(location.href));
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  const retireInvitation = useCallback((room: string, key: string) => {
    setEnteredURL(previous => {
      const url = new URL(previous);
      const current = roomAddress(url.hash);
      if (current.room !== room || current.invite !== key) return previous;
      url.hash = roomHash(room);
      return url.href;
    });
  }, []);
  return { targetURL: clientNavigationTarget(enteredURL, roomId), retireInvitation };
}

export function clientNavigationTarget(enteredURL: string, roomId?: string): string {
  const url = new URL(enteredURL);
  const { room, invite } = roomAddress(url.hash);
  const target = roomId ?? room;
  const sameRoom = !!target && target === room;
  url.hash = roomHash(target ?? "", sameRoom ? invite ?? undefined : undefined);
  return url.href;
}
