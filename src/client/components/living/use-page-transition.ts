import { useLayoutEffect, useRef, type RefObject } from "react";
import { motionDuration, standardEasing } from "../../ui/animation";

function pageMotion(element: HTMLElement) {
  const duration = motionDuration(element, "surface");
  return duration ? { duration, easing: standardEasing(element) } : null;
}

/** A page slides in from the side it lies on: from ahead of the page it replaces when `forward`, else from behind. */
export function slidePage(page: HTMLElement, forward: boolean) {
  const options = pageMotion(page);
  if (options) page.animate([{ opacity: .25, transform: `translateX(${forward ? 12 : -12}px)` }, { opacity: 1, transform: "none" }], options);
}

/**
 * One surface, several pages: a row leads into a page that slides in from the side it lies on, and the way back
 * slides home. The surface's height follows its page instead of jumping. Pages are the `[data-page]` elements
 * inside the surface; `depth` is how far the shown page lies from the first.
 */
export function usePageTransition(surface: RefObject<HTMLElement | null>, depth: number) {
  const last = useRef<{ depth: number; height: number }>(undefined);
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const previous = last.current, height = element.offsetHeight;
    last.current = { depth, height };
    if (!previous || previous.depth === depth) return;
    const options = pageMotion(element);
    if (!options) return;
    if (previous.height !== height) element.animate([{ height: `${previous.height}px` }, { height: `${height}px` }], options);
    for (const page of element.querySelectorAll<HTMLElement>("[data-page]:not([hidden])")) slidePage(page, depth > previous.depth);
  });
}
