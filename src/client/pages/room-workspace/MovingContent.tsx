import { useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

function move(node: HTMLElement, parent: HTMLElement | null) {
  if (!parent || node.parentElement === parent) return;
  if (node.isConnected && parent.isConnected && "moveBefore" in parent) parent.moveBefore(node, null);
  else parent.append(node);
}

/** Content that one of several places shows, taken to the next without remounting it. */
export function MovingContent({ home, children }: { home: RefObject<HTMLElement | null>; children: ReactNode }) {
  const [target] = useState(() => {
    const node = document.createElement("div");
    node.style.display = "contents";
    return node;
  });
  // A stable ref can point to a new element, so each render looks again.
  useLayoutEffect(() => { move(target, home.current); });
  useEffect(() => () => target.remove(), [target]);
  return createPortal(children, target);
}
