import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { closeLayer, layerHistoryChange, openLayers, useLayer } from "../ui/layer-history";
import { rememberRoom, selectedRoom } from "./navigation";

type RoomPane = "room" | "rooms" | "people" | "chat";
type SidePane = Exclude<RoomPane, "room">;

function paneFromHistory(): RoomPane {
  const pane = typeof history !== "undefined" && history.state?.piikRoomPane;
  return pane === "rooms" || pane === "people" || pane === "chat" ? pane : "room";
}

function rememberPane(pane: SidePane) {
  const entry = { ...history.state, piikRoomPane: pane };
  if (paneFromHistory() === "room") history.pushState(entry, "");
  else history.replaceState(entry, "");
}

export function reloadFromRoomLayer(url: string): void {
  const { piikRoomLayer: _layer, ...page } = history.state ?? {};
  history.replaceState(page, "", url);
  location.reload();
}

/** User-opened panes share one history entry above the room. */
export function useRoomPane(restoreRoom?: (id: string) => void) {
  const [pane, display] = useState(paneFromHistory);
  const closing = useRef<{ roomId?: string; source?: string; pane?: SidePane } | null>(null);
  const layerEntry = useRef<"open" | "returning" | null>(null);
  useEffect(() => {
    const topLayer = () => openLayers(document, true).next().value;
    const syncLayer = () => {
      if (layerEntry.current === "returning" || closing.current) return;
      if (topLayer()) {
        if (!history.state?.piikRoomLayer) history.pushState({ ...history.state, piikRoomLayer: true }, "");
        layerEntry.current = "open";
      } else if (layerEntry.current === "open" && history.state?.piikRoomLayer) {
        layerEntry.current = "returning";
        history.back();
      }
    };
    const restore = () => {
      if (layerEntry.current === "open" && !history.state?.piikRoomLayer && !closing.current) {
        const top = topLayer();
        // Commit a React-owned close before deciding whether the marker is still needed.
        if (top) flushSync(() => closeLayer(top));
      }
      layerEntry.current = history.state?.piikRoomLayer ? "open" : null;
      const destination = closing.current;
      closing.current = null;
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
  }, [restoreRoom]);

  const navigate = useCallback((next: RoomPane, roomId?: string) => {
    const previous = paneFromHistory();
    if (closing.current) {
      if (roomId !== undefined) closing.current.roomId = roomId;
      return;
    }
    if (previous !== next || next === "room" && roomId !== undefined && history.state?.piikRoomLayer) {
      try {
        if (next === "room") {
          closing.current = { roomId, source: location.href };
          const depth = Number(previous !== "room") + Number(!!history.state?.piikRoomLayer);
          history.go(-depth);
          return;
        }
        if (history.state?.piikRoomLayer) {
          // Finish retiring the overlay's entry before recording the new pane.
          closing.current = { pane: next };
          for (const layer of openLayers(document, true)) closeLayer(layer);
          if (layerEntry.current !== "returning") history.back();
          return;
        }
        rememberPane(next);
      } catch {
        closing.current = null;
      }
    }
    if (restoreRoom && roomId !== undefined) rememberRoom(roomId);
    display(next);
  }, [restoreRoom]);

  useLayer(pane !== "room", () => navigate("room"));
  return { pane, navigate };
}
