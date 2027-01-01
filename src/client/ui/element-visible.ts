/** Check layout in the surface that owns the control, including detached panels. Callers use the options' first names:
    opacityProperty and visibilityProperty do nothing before Chrome 121. */
export function elementVisible<T extends Element>(element: T | null | undefined, options?: CheckVisibilityOptions): element is T {
  if (!element) return false;
  if (element.checkVisibility) return element.checkVisibility(options);
  if (!element.getClientRects().length) return false;
  const view = element.ownerDocument.defaultView;
  if (!view) return false;
  if (options?.checkVisibilityCSS && view.getComputedStyle(element).visibility !== "visible") return false;
  if (options?.checkOpacity) {
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (view.getComputedStyle(node).opacity === "0") return false;
    }
  }
  return true;
}
