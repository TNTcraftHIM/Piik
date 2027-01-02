import { useSyncExternalStore } from "react";

const TOUCH = "(hover: none) and (pointer: coarse) and (not (any-pointer: fine))";
function observe(changed: () => void) {
  const query = window.matchMedia?.(TOUCH);
  query?.addEventListener("change", changed);
  return () => query?.removeEventListener("change", changed);
}
const touchOnly = () => window.matchMedia?.(TOUCH).matches ?? false;
/** A phone or tablet without a mouse or trackpad: a word about keys has no use there. */
export const useTouchOnly = () => useSyncExternalStore(observe, touchOnly, () => false);
