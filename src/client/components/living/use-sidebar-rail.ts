import { useLayoutEffect, useState, type RefObject } from "react";
import { useSurfaceDocument } from "../../ui/panel-window";
import { reducedMotion, whenStill } from "../../ui/animation";

/** The workspace's edges a sidebar's content is covered by: its own and the one in the bar above it. */
const SIDEBAR_EDGES = ["--workspace-sidebar-edge", "--site-bar-edge"];

/** How far a sidebar has gone to its rail. While its edge is moving in it is "folding" and its content keeps its full
    form; once the edge rests it is "folded" and the content takes the rail's form. Opening brings the full form back
    at once. The workspace states the result as `data-sidebar-rail`. */
export function useSidebarRail(rail: boolean, sidebar: RefObject<HTMLElement | null>): "folding" | "folded" | undefined {
  const [settled, setSettled] = useState(rail);
  const owner = useSurfaceDocument();
  // A still sidebar goes straight to its final form without laying out the room twice.
  if (rail !== settled && (!rail || (owner && reducedMotion(owner)))) setSettled(rail);
  useLayoutEffect(() => rail && !settled
    ? whenStill(sidebar.current?.closest(".lr-workspace-shell"), () => setSettled(true), SIDEBAR_EDGES) : undefined, [rail, settled, sidebar]);
  return rail ? settled ? "folded" : "folding" : undefined;
}
