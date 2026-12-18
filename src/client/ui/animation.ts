/** Shared CSS tokens use milliseconds; callers pass an element in the rendered surface. */
export function motionDuration(element: Element, role: "press" | "feedback" | "control" | "surface" | "emphasis"): number {
  return parseFloat(element.ownerDocument.defaultView!.getComputedStyle(element).getPropertyValue(`--motion-${role}`));
}

/** The easing for changes of size and place, read like the durations from the rendered surface. */
export function standardEasing(element: Element): string {
  return element.ownerDocument.defaultView!.getComputedStyle(element).getPropertyValue("--ease-standard").trim();
}

/** Restart the CSS animations owned by one marked interactive graphic. */
export function replaySvgAnimations(root: Element): void {
  const elements = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const element of elements) {
    for (const animation of element.getAnimations()) {
      animation.cancel();
      animation.play();
    }
  }
}

/** Replay on entering the control unless its beforeReplay hook returns false. */
export function bindSvgReplayOnPointerEnter(
  graphic: SVGSVGElement,
  beforeReplay?: () => boolean | void,
): () => void {
  const control = graphic.closest<HTMLElement>("button, a[href], [role='button']");
  const owner = control ?? graphic.closest("[role='img']") ?? graphic;
  const replay = () => {
    if (beforeReplay?.() !== false) replaySvgAnimations(graphic);
  };
  const handlePointerOver = (event: Event) => {
    const pointer = event as PointerEvent;
    if (pointer.pointerType === "touch") return;
    if (pointer.relatedTarget instanceof Node && owner.contains(pointer.relatedTarget)) {
      return;
    }
    replay();
  };
  owner.addEventListener("pointerover", handlePointerOver);
  // Listening for focus on a decorative SVG can put it in the browser's Tab order.
  const handleFocus = () => {
    if (control?.matches(":focus-visible")) replay();
  };
  control?.addEventListener("focus", handleFocus);
  return () => {
    owner.removeEventListener("pointerover", handlePointerOver);
    control?.removeEventListener("focus", handleFocus);
  };
}
