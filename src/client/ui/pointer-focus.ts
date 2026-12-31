/** Focus that arrived by keyboard: what a control hidden while idle counts as a reason to stay in view. */
export const keyboardFocus = ":focus-visible:not([data-pointer-focus])";

/** Whether text goes in with a keyboard on the screen, which rises with the caret and so waits for the person's own press. */
export function usesTouchInput(element: Element) {
  return !!element.ownerDocument.defaultView?.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

/**
 * Marks the element a press focused for as long as it keeps that focus. A browser starts to match `:focus-visible` on it
 * at the next key of any kind, a push-to-talk key too, so that selector alone cannot tell how the focus arrived.
 */
export function trackPointerFocus(page: Document): void {
  page.addEventListener("focusin", ({ target }) => {
    if (target instanceof Element && !target.matches(":focus-visible")) target.setAttribute("data-pointer-focus", "");
  }, true);
  page.addEventListener("focusout", ({ target }) => {
    // Leaving the window keeps the page's focus, so its mark is still there on the return.
    if (target instanceof Element && target !== page.activeElement) target.removeAttribute("data-pointer-focus");
  }, true);
}
