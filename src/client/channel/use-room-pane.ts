import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { closeLayer, layerHistoryChange, openLayers, useLayer } from "../ui/layer-history";
import { rememberRoom, selectedRoom } from "./navigation";

export type RoomPanel = "people" | "chat" | "connections";
type RoomPane = "room" | "rooms" | RoomPanel;
type SidePane = Exclude<RoomPane, "room">;

function paneFromHistory(): RoomPane {
  const pane = typeof history !== "undefined" && history.state?.piikRoomPane;
  return pane === "rooms" || pane === "people" || pane === "chat" || pane === "connections" ? pane : "room";
}

function rememberPane(pane: SidePane) {
  const entry = { ...history.state, piikRoomPane: pane };
  if (paneFromHistory() === "room") history.pushState(entry, "");
  else history.replaceState(entry, "");
}

// History entries belong to independently dismissible layers. Re-pushing an entry
// from popstate can make WebView skip the entire room on the next system Back.
function layerDepth(): number {
  const depth = history.state?.piikRoomLayer;
  return depth === true ? 1 : Number.isSafeInteger(depth) && depth > 0 ? depth : 0;
}

function layers() {
  return [...openLayers(document, true)];
}

/** User-opened panes share one history entry above the room. */
export function useRoomPane(restoreRoom?: (id: string) => void) {
  const [pane, display] = useState(paneFromHistory);
  const [layerOpen, setLayerOpen] = useState(false);
  const closing = useRef<{ roomId?: string; source?: string; pane?: SidePane } | null>(null);
  const traversing = useRef(false);

  const move = useCallback((delta: number) => {
    if (!delta || traversing.current) return;
    traversing.current = true;
    history.go(delta);
  }, []);

  useEffect(() => {
    const syncLayer = (change?: Event) => {
      if (traversing.current || closing.current) return;
      const depth = layerDepth(), count = layers().length;
      setLayerOpen(count > 0);
      if (count < depth) {
        // Only a live dismissal should navigate. Forward and reload can revisit
        // a marker whose original layer no longer exists.
        if (change) move(count - depth);
        else {
          const { piikRoomLayer: _layer, ...page } = history.state;
          history.replaceState(count ? { ...page, piikRoomLayer: count } : page, "");
        }
        return;
      }
      for (let level = depth + 1; level <= count; level++) {
        history.pushState({ ...history.state, piikRoomLayer: level }, "");
      }
    };
    const restore = () => {
      const depth = layerDepth();
      const fromControl = traversing.current;
      traversing.current = false;
      const destination = closing.current;
      if (destination) {
        // A previous close may already have started its own history traversal.
        const remaining = depth + Number(!destination.pane && paneFromHistory() !== "room");
        if (remaining) { move(-remaining); return; }
        closing.current = null;
      } else if (!fromControl) {
        // A single dismissal can retire multiple layers. Stop at a dialog that refuses to close.
        let opened = layers();
        while (opened.length > depth) {
          const top = opened[0]!;
          flushSync(() => closeLayer(top));
          const next = layers();
          if (next.length >= opened.length) { move(opened.length - depth); return; }
          opened = next;
        }
      }
      if (restoreRoom) {
        if (destination?.roomId !== undefined) rememberRoom(destination.roomId, destination.source);
        restoreRoom(destination?.roomId ?? selectedRoom());
      }
      if (destination?.pane) rememberPane(destination.pane);
      display(paneFromHistory());
      syncLayer();
    };
    const listeners = new AbortController();
    window.addEventListener("popstate", restore, { signal: listeners.signal });
    document.addEventListener(layerHistoryChange, syncLayer, { signal: listeners.signal });
    syncLayer();
    return () => listeners.abort();
  }, [move, restoreRoom]);

  const navigate = useCallback((next: RoomPane, roomId?: string) => {
    const previous = paneFromHistory();
    if (closing.current) {
      if (roomId !== undefined) closing.current.roomId = roomId;
      return;
    }
    const depth = layerDepth();
    if (previous !== next || next === "room" && roomId !== undefined && depth) {
      try {
        if (next === "room" || depth) {
          closing.current = next === "room" ? { roomId, source: location.href } : { pane: next };
          for (const layer of openLayers(document, true)) closeLayer(layer);
          move(-depth - Number(next === "room" && previous !== "room"));
          return;
        }
        rememberPane(next);
      } catch {
        traversing.current = false;
        closing.current = null;
      }
    }
    if (restoreRoom && roomId !== undefined) rememberRoom(roomId);
    display(next);
  }, [move, restoreRoom]);

  useLayer(pane !== "room", () => navigate("room"));
  return { pane, navigate, layerOpen };
}
