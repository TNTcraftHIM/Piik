import { useCallback, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { closeLayer, layerHistoryChange, openLayerNames, openLayers, recordedLayers, withLayers } from "../ui/layer-history";
import { rememberRoom, selectedRoom } from "./navigation";

// A room selection replaces the page below its layers. Keep the page and its
// temporary history entries together, separate from links opened in the same tab.
function pushLayers(names: string[]) {
  if (!history.state?.piikRoomPage) {
    history.replaceState({ ...history.state, piikRoomPage: crypto.randomUUID() }, "");
  }
  history.pushState(withLayers(names), "");
}

/** Gives every layer open over the room a history entry, so Back closes them one by one, and returns how a room is
    selected: all of them close and the page under them takes the room. */
export function useRoomHistory(restoreRoom?: (id: string) => void) {
  const closing = useRef<{ roomId: string; source: string } | null>(null);
  const traversing = useRef(false);
  // replaceState cannot update an entry in forward history. Keep just the room ID
  // for each changed page in this document, never its URL or invitation.
  const replacements = useRef(new Map<string, string>());
  const remember = useCallback((room: string, source?: string) => {
    rememberRoom(room, source);
    const page = history.state?.piikRoomPage;
    if (page) {
      const selections = replacements.current;
      // Forward entries can be discarded without notifying the old page.
      // Bound this document's remembered choices by the available history.
      selections.delete(page);
      selections.set(page, room);
      while (selections.size > history.length) selections.delete(selections.keys().next().value!);
    }
  }, []);

  const move = useCallback((delta: number) => {
    if (!delta || traversing.current) return;
    traversing.current = true;
    history.go(delta);
  }, []);

  useEffect(() => {
    const syncLayers = (change?: Event) => {
      if (traversing.current || closing.current) return;
      const open = openLayerNames(document), depth = recordedLayers().length;
      // Only a live dismissal should navigate. Forward and reload can revisit an entry whose layers no longer exist.
      // A new entry pushed there instead can make a WebView skip the entire room on the next system Back.
      if (change && open.length < depth) { move(open.length - depth); return; }
      for (let level = depth + 1; level <= open.length; level++) pushLayers(open.slice(0, level));
      if (open.join() !== recordedLayers().join()) history.replaceState(withLayers(open), "");
    };
    const restore = () => {
      const depth = recordedLayers().length;
      const fromControl = traversing.current;
      traversing.current = false;
      const destination = closing.current;
      if (destination) {
        // A previous close may already have started its own history traversal.
        if (depth) { move(-depth); return; }
        closing.current = null;
      } else if (!fromControl) {
        // A single dismissal can retire multiple layers. Stop at a dialog that refuses to close.
        let opened = [...openLayers(document, true)];
        while (opened.length > depth) {
          const top = opened[0]!;
          flushSync(() => closeLayer(top));
          const next = [...openLayers(document, true)];
          if (next.length >= opened.length) { move(opened.length - depth); return; }
          opened = next;
        }
      }
      if (restoreRoom) {
        const replacement = replacements.current.get(history.state?.piikRoomPage);
        if (destination) remember(destination.roomId, destination.source);
        else if (replacement !== undefined && replacement !== selectedRoom()) rememberRoom(replacement);
        restoreRoom(destination?.roomId ?? replacement ?? selectedRoom());
      }
      syncLayers();
    };
    const listeners = new AbortController();
    window.addEventListener("popstate", restore, { signal: listeners.signal });
    document.addEventListener(layerHistoryChange, syncLayers, { signal: listeners.signal });
    syncLayers();
    return () => listeners.abort();
  }, [move, restoreRoom, remember]);

  return useCallback((roomId: string) => {
    for (const layer of openLayers(document, true)) closeLayer(layer);
    // An earlier selection is still on its way to the page.
    if (closing.current) { closing.current.roomId = roomId; return; }
    const depth = recordedLayers().length;
    if (depth) {
      closing.current = { roomId, source: location.href };
      move(-depth);
    } else if (restoreRoom) remember(roomId);
  }, [move, restoreRoom, remember]);
}
