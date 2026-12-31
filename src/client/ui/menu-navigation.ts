import type { KeyboardEvent } from "react";

export function navigateMenu(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const menu = event.currentTarget;
  const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitemcheckbox"]:not(:disabled), [role="menuitem"]'));
  const current = items.findIndex(item => item === menu.ownerDocument.activeElement);
  if (current < 0) return;
  let next: HTMLElement | undefined;
  if (event.key === "ArrowDown") next = items[current + 1] ?? items[0];
  else if (event.key === "ArrowUp") next = items[current - 1] ?? items.at(-1);
  else if (event.key === "Home") next = items[0];
  else if (event.key === "End") next = items.at(-1);
  else if (event.key.length === 1 && event.key !== " ") {
    // Typing belongs to the menu, also when no item starts with it.
    event.preventDefault();
    next = [...items.slice(current + 1), ...items.slice(0, current + 1)].find(item =>
      (item.querySelector(".lr-choice-menu-label") ?? item).textContent?.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
  }
  if (next) {
    event.preventDefault();
    next.focus();
  }
}
