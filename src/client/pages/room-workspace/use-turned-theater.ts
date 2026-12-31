import { useEffect, useEffectEvent } from "react";
import { onPhone } from "../../lib/workspace-metrics";
import { openLayers } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";

/** Turning a phone on its side gives the picture on the stage the window, and turning it back returns to the room.
    What the person has open, or a message they are writing, keeps its place. */
export function useTurnedTheater(pictureId: string | null, setTheater: (id: string | null) => void) {
  const owner = useSurfaceDocument();
  const turn = useEffectEvent((page: Document, sideways: boolean) => {
    if (!sideways) setTheater(null);
    else if (pictureId && !page.fullscreenElement && !page.activeElement?.matches("input, textarea") && !openLayers(page).next().value) setTheater(pictureId);
  });
  useEffect(() => {
    const view = owner?.defaultView, orientation = view?.screen?.orientation;
    if (!owner || !view || !orientation || !onPhone(view)) return;
    // Turning from one side to the other keeps the person's manual choice.
    const sideways = () => orientation.type.startsWith("landscape");
    let previous = sideways();
    const turned = () => {
      const next = sideways();
      if (next === previous) return;
      previous = next;
      turn(owner, next);
    };
    orientation.addEventListener("change", turned);
    return () => orientation.removeEventListener("change", turned);
  }, [owner]);
}
