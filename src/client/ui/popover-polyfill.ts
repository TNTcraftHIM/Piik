import { apply } from "@oddbird/popover-polyfill/fn";

// Let the innermost menu handle Escape before the polyfill closes its parents.
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const selector = '[popover="auto"]:popover-open';
  const top = [...document.querySelectorAll<HTMLElement>(selector)].find(menu => !menu.querySelector(selector));
  if (!top) return;
  event.preventDefault();
  if (!event.isComposing) top.hidePopover();
});
apply();
