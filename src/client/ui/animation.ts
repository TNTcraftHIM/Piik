/** The same two ways a surface asks for reduced motion as in its stylesheet. */
export function reducedMotion(owner: Document): boolean {
  return owner.documentElement.hasAttribute("data-reduced-motion")
    || !!owner.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Minifiers may serialize a CSS duration in seconds. Timers and Web Animations use milliseconds. */
export function cssMilliseconds(value: string): number {
  const time = value.trim().toLowerCase();
  if (time.endsWith("ms")) return Number(time.slice(0, -2));
  if (time.endsWith("s")) return Number(time.slice(0, -1)) * 1_000;
  return 0;
}

export function motionDuration(element: Element, role: "press" | "feedback" | "control" | "surface" | "emphasis"): number {
  const view = element.ownerDocument.defaultView!;
  return cssMilliseconds(view.getComputedStyle(element).getPropertyValue(`--motion-${role}`));
}

/** Waits until a movement of this page is over, counted from `since`; without motion there is nothing to wait for. */
export function pageMotion(role: "launch-draw" | "launch-show", since = performance.now()): Promise<void> {
  const duration = cssMilliseconds(getComputedStyle(document.documentElement).getPropertyValue(`--motion-${role}`));
  const left = since + duration - performance.now();
  return left > 0 ? new Promise(resolve => setTimeout(resolve, left)) : Promise.resolve();
}

/** The easing for changes of size and place, read like the durations from the rendered surface. */
export function standardEasing(element: Element): string {
  return element.ownerDocument.defaultView!.getComputedStyle(element).getPropertyValue("--ease-standard").trim();
}

/** Reports when the animations running on an element have ended, at once when there are none; `properties` waits for
    the transitions of those alone. Returns the way to stop waiting. */
export function whenStill(element: Element | null | undefined, report: () => void, properties?: readonly string[]): () => void {
  let waiting = true;
  const animations = (element?.getAnimations() ?? [])
    .filter(animation => !properties || properties.includes((animation as CSSTransition).transitionProperty));
  if (!animations.length) report();
  else void Promise.allSettled(animations.map(animation => animation.finished)).then(() => { if (waiting) report(); });
  return () => { waiting = false; };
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
