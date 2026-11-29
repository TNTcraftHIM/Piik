import { useEffectEvent, useLayoutEffect, type RefObject } from "react";
import { useSurfaceDocument } from "./panel-window";
import { isDismissKey } from "./shortcut-key";

type Layer = HTMLElement | (() => void);
type Entry = { current(): Layer | null; history: boolean };
const layers = new WeakMap<Document, Set<Entry>>();
export const layerHistoryChange = "piik-layer-history-change";
const polyfilled = new WeakSet<Document>();

/** Newest first. A close can retire another entry (e.g. the picker's wrapper). */
export function* openLayers(owner: Document, historyOnly = false) {
  for (const entry of [...(layers.get(owner) ?? [])].reverse()) {
    if (historyOnly && !entry.history) continue;
    const layer = entry.current();
    if (layer) yield layer;
  }
}

export function closeLayer(layer: Layer) {
  if (typeof layer === "function") layer();
  else if (layer.localName === "dialog") {
    const dialog = layer as HTMLDialogElement;
    if (typeof dialog.requestClose === "function") dialog.requestClose();
    else if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
  } else layer.hidePopover();
}

function escape(owner: Document, event: KeyboardEvent) {
  if (!isDismissKey(event)) return;
  const top = openLayers(owner).next().value;
  if (typeof top === "function" || (polyfilled.has(owner) && top?.popover === "auto")) {
    event.preventDefault();
    closeLayer(top);
  }
}
function onKeyDown(this: Window, event: KeyboardEvent) { escape(this.document, event); }

/** OddBird installs a document listener that hides every auto popover. Intercept
 * it at the same bubble target, after controls and before apply() installs it. */
export function installPopoverEscape(owner: Document) {
  polyfilled.add(owner);
  owner.addEventListener("keydown", event => {
    if ((event.key !== "Escape" && event.key !== "Esc") || event.defaultPrevented || !layers.get(owner)?.size) return;
    event.stopImmediatePropagation();
    escape(owner, event);
  });
}

function register(owner: Document, current: Entry["current"], history: boolean) {
  const stack = layers.get(owner) ?? new Set<Entry>();
  const view = polyfilled.has(owner) ? null : owner.defaultView;
  if (!stack.size) view?.addEventListener("keydown", onKeyDown);
  layers.set(owner, stack);
  const entry = { current, history };
  stack.add(entry);
  // A closing picker can hand its history entry to a dialog in this commit.
  const notify = () => { if (history) queueMicrotask(() => owner.dispatchEvent(new Event(layerHistoryChange))); };
  notify();
  return () => {
    stack.delete(entry);
    if (!stack.size) view?.removeEventListener("keydown", onKeyDown);
    notify();
  };
}

function registerElement(element: HTMLElement, current: Entry["current"], history: boolean) {
  const owner = element.ownerDocument;
  return register(owner, () => element.ownerDocument === owner && element.isConnected && element.matches(":modal, :popover-open") ? current() : null, history);
}

export function useLayerHistory(ref: RefObject<HTMLElement | null>, open: boolean) {
  const surface = useSurfaceDocument();
  useLayoutEffect(() => {
    const element = ref.current;
    if (open && element) return registerElement(element, () => element, true);
  }, [ref, open, surface]);
}

/** Register at the native transition, before a queued toggle mounts children. */
export function observePopover(element: HTMLElement | null, current: Entry["current"] = () => element, history = true) {
  if (!element) return;
  let remove: (() => void) | undefined;
  const beforeToggle = (event: ToggleEvent) => {
    remove?.();
    remove = event.newState === "open" ? registerElement(element, current, history) : undefined;
  };
  // A browser-initiated beforetoggle can run microtasks before :popover-open matches.
  const toggled = () => element.ownerDocument.dispatchEvent(new Event(layerHistoryChange));
  if (element.matches(":popover-open")) remove = registerElement(element, current, history);
  element.addEventListener("beforetoggle", beforeToggle);
  if (history) element.addEventListener("toggle", toggled);
  return () => {
    element.removeEventListener("beforetoggle", beforeToggle);
    element.removeEventListener("toggle", toggled);
    remove?.();
  };
}

export function useLayer(open: boolean, close: () => void, history = false, owner?: Document | null) {
  const surface = useSurfaceDocument();
  const doc = owner ?? surface;
  const dismiss = useEffectEvent(close);
  useLayoutEffect(() => {
    if (open && doc) return register(doc, () => dismiss, history);
  }, [open, doc, history]);
}
