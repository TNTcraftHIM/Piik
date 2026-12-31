import { useEffectEvent, useLayoutEffect, type RefObject } from "react";
import { useSurfaceDocument } from "./panel-window";
import { isDismissKey } from "./shortcut-key";

type Layer = HTMLElement | (() => void);
/** The page's own steps, lowest first: the overview's join form and the room's drawers. They lie under every other layer,
    whatever opened first: turning a phone makes a drawer of an open panel while a dialog is open over it. */
const drawers = ["join", "people", "chat", "rooms"] as const;
export type Drawer = typeof drawers[number];
/** An open task: a dialog over the page, or a settings sheet beside the room. */
export const openDialog = "dialog:is(:modal, :popover-open)";
type Entry = { current(): Layer | null; history: boolean | Drawer };
const layers = new WeakMap<Document, Set<Entry>>();
export const layerHistoryChange = "piik-layer-history-change";

/** The layers a history entry stands for, lowest first: a step of the page by its name, by which a reload opens a drawer
    again, and any other as an empty string. */
export const recordedLayers = (): (Drawer | "")[] => globalThis.history?.state?.piikRoomLayers ?? [];

/** This history entry's state, standing for these layers. */
export function withLayers(names: string[]) {
  const { piikRoomLayers: _layers, ...page } = history.state ?? {};
  return names.length ? { ...page, piikRoomLayers: names } : page;
}

/** Leaves the entry to the page that takes its place. The dialog it stood for then closes without a step back. */
export function releaseLayerEntry(url?: string): void {
  history.replaceState(withLayers(recordedLayers().filter(Boolean)), "", url);
}

export function reloadFromRoomLayer(url: string): void {
  releaseLayerEntry(url);
  location.reload();
}

const level = ({ history }: Entry) => typeof history === "string" ? drawers.indexOf(history) : drawers.length;
const stacked = (owner: Document) => [...(layers.get(owner) ?? [])].reverse().sort((a, b) => level(b) - level(a));

/** Newest first. A close can retire another entry (e.g. the picker's wrapper). */
export function* openLayers(owner: Document, historyOnly = false) {
  for (const entry of stacked(owner)) {
    if (historyOnly && !entry.history) continue;
    const layer = entry.current();
    if (layer) yield layer;
  }
}

/** The open layers with a history entry, named as `recordedLayers` names them. */
export const openLayerNames = (owner: Document) => stacked(owner).filter(entry => entry.history && entry.current())
  .map(({ history }) => typeof history === "string" ? history : "").reverse();

/** Closes what is open above the page's own steps. */
export function closeOverDrawers(owner: Document | null) {
  for (const entry of owner ? stacked(owner) : []) {
    const layer = entry.history === true && entry.current();
    if (layer) closeLayer(layer);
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
  if (typeof top === "function") {
    event.preventDefault();
    closeLayer(top);
  }
}
function onKeyDown(this: Window, event: KeyboardEvent) { escape(this.document, event); }

function register(owner: Document, current: Entry["current"], history: Entry["history"]) {
  const stack = layers.get(owner) ?? new Set<Entry>();
  const view = owner.defaultView;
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

/** The browser takes a modal's close requests. A dialog that stands as a popover has none, so its own `close` answers. */
export function useLayerHistory(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  const surface = useSurfaceDocument();
  const dismiss = useEffectEvent(close);
  useLayoutEffect(() => {
    const element = ref.current;
    if (open && element) return registerElement(element, () => element.popover ? dismiss : element, true);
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

/** `history` gives the layer a step of its own for Back; one of the page's own steps gives its name. */
export function useLayer(open: boolean, close: () => void, history: boolean | Drawer = false, owner?: Document | null) {
  const surface = useSurfaceDocument();
  const doc = owner ?? surface;
  const dismiss = useEffectEvent(close);
  useLayoutEffect(() => {
    if (open && doc) return register(doc, () => dismiss, history);
  }, [open, doc, history]);
}
