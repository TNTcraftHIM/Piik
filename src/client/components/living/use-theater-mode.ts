import { useEffect } from "react";
import { useLayer } from "../../ui/layer-history";

/** The stage owns theater presentation; room membership and drafts stay mounted. */
export function useTheaterMode(open: boolean, close: () => void) {
  useLayer(open, close, true);
  useEffect(() => {
    if (!open) return;
    document.body.classList.add("lr-theater-open");
    return () => document.body.classList.remove("lr-theater-open");
  }, [open]);
}
