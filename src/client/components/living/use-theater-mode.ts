import { useEffect, useState } from "react";
import { useLayer } from "../../ui/layer-history";

/** The stage owns theater presentation; room membership and drafts stay mounted. */
export function useTheaterMode() {
  const [theaterMode, setTheaterMode] = useState(false);
  useLayer(theaterMode, () => setTheaterMode(false), true);
  useEffect(() => {
    if (!theaterMode) return;
    document.body.classList.add("lr-theater-open");
    return () => document.body.classList.remove("lr-theater-open");
  }, [theaterMode]);
  return [theaterMode, setTheaterMode] as const;
}
