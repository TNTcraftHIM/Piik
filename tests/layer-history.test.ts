import { afterEach, expect, test, vi } from "vitest";
import { closeLayer, installPopoverEscape, layerHistoryChange, observePopover, openLayers, useLayer, useLayerHistory } from "../src/client/ui/layer-history";

const cleanups = vi.hoisted(() => [] as Array<() => void>);
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffectEvent: (fn: unknown) => fn,
  useLayoutEffect: (effect: () => (() => void) | undefined) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  },
}));
vi.mock("../src/client/ui/panel-window", () => ({ useSurfaceDocument: () => document }));

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllGlobals();
});

function surface() {
  const doc = new EventTarget() as Document;
  Object.assign(doc, { defaultView: Object.assign(new EventTarget(), { document: doc }) });
  vi.stubGlobal("document", doc);
  return doc;
}

function key(target: EventTarget, fields: Partial<KeyboardEvent> = {}, consumed = false) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape", ...fields });
  if (consumed) event.preventDefault();
  target.dispatchEvent(event);
  return event;
}

function popover(ownerDocument: Document, current?: () => (() => void) | null, history = true) {
  let shown = false;
  const element = Object.assign(new EventTarget(), {
    ownerDocument, localName: "div", popover: "auto", isConnected: true, matches: () => shown,
    hidePopover: vi.fn(() => toggle(false)),
  });
  function toggle(open: boolean) {
    element.dispatchEvent(Object.assign(new Event("beforetoggle"), { newState: open ? "open" : "closed" }));
    shown = open;
    element.dispatchEvent(Object.assign(new Event("toggle"), { newState: open ? "open" : "closed" }));
  }
  cleanups.push(observePopover(element as unknown as HTMLElement, current, history)!);
  toggle(true);
  return element;
}

test("one window listener closes only the last layer and leaves when the last owner unmounts", () => {
  const view = surface().defaultView!;
  const add = vi.spyOn(view, "addEventListener"), remove = vi.spyOn(view, "removeEventListener");
  const first = vi.fn(), second = vi.fn();
  useLayer(true, first);
  useLayer(true, second);
  expect(add.mock.calls).toEqual([["keydown", expect.any(Function)]]);
  expect(key(view).defaultPrevented).toBe(true);
  expect(second).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
  cleanups.pop()!();
  key(view);
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  cleanups.pop()!();
  expect(remove.mock.calls).toEqual(add.mock.calls);
  expect(key(view).defaultPrevented).toBe(false);
});

test("consumed, composing, repeat and unrelated keys leave the layer open", () => {
  const view = surface().defaultView!, close = vi.fn();
  useLayer(true, close);
  key(view, {}, true);
  for (const fields of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { key: "Enter" }]) {
    expect(key(view, fields).defaultPrevented).toBe(false);
  }
  expect(close).not.toHaveBeenCalled();
});

test("native dismissal belongs to the browser until a newer custom layer opens", () => {
  const doc = surface(), view = doc.defaultView!;
  const theater = vi.fn(), panel = vi.fn();
  useLayer(true, theater, true);
  const menu = popover(doc);
  expect(key(view).defaultPrevented).toBe(false);
  expect(menu.hidePopover).not.toHaveBeenCalled();
  useLayer(true, panel, true);
  expect(key(view).defaultPrevented).toBe(true);
  expect(panel).toHaveBeenCalledOnce();
  expect(menu.hidePopover).not.toHaveBeenCalled();
  expect(theater).not.toHaveBeenCalled();
});

test("a suppressed hint yields to the visible hint and neither touches history", async () => {
  const doc = surface(), changed = vi.fn(), focused = vi.fn(), hover = vi.fn();
  doc.addEventListener(layerHistoryChange, changed);
  popover(doc, () => focused, false);
  let visible = false;
  popover(doc, () => visible ? hover : null, false);
  key(doc.defaultView!);
  expect(focused).toHaveBeenCalledOnce();
  expect(hover).not.toHaveBeenCalled();
  visible = true;
  key(doc.defaultView!);
  expect(hover).toHaveBeenCalledOnce();
  expect(focused).toHaveBeenCalledOnce();
  expect([...openLayers(doc, true)]).toEqual([]);
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Promise.resolve();
  expect(changed).not.toHaveBeenCalled();
});

test("a detached document closes only its own layer", () => {
  const main = surface(), closeMain = vi.fn(), closeChild = vi.fn();
  useLayer(true, closeMain);
  const child = surface();
  useLayer(true, closeChild);
  key(child.defaultView!);
  expect(closeChild).toHaveBeenCalledOnce();
  expect(closeMain).not.toHaveBeenCalled();
  cleanups.pop()!();
  expect(key(child.defaultView!).defaultPrevented).toBe(false);
  key(main.defaultView!);
  expect(closeMain).toHaveBeenCalledOnce();
});

test("a failed pin consumes Escape and leaves editing in front of the detached window", () => {
  const view = surface().defaultView!, closeWindow = vi.fn();
  const pin = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  useLayer(true, closeWindow);
  useLayer(true, () => { if (pin()) finishEditing(); });
  const finishEditing = cleanups.pop()!;
  expect(key(view).defaultPrevented).toBe(true);
  expect(key(view).defaultPrevented).toBe(true);
  expect(pin).toHaveBeenCalledTimes(2);
  expect(closeWindow).not.toHaveBeenCalled();
  key(view);
  expect(closeWindow).toHaveBeenCalledOnce();
});

test("the polyfill closes the last auto, shields lower autos and honors a dialog veto", () => {
  const doc = surface(), close = vi.fn(), closeAll = vi.fn();
  installPopoverEscape(doc);
  doc.addEventListener("keydown", event => { if (!event.defaultPrevented) closeAll(); });
  const first = popover(doc), second = popover(doc);
  key(doc, {}, true);
  key(doc, { key: "Esc" });
  key(doc, { keyCode: 229 });
  key(doc, { repeat: true });
  expect(second.hidePopover).not.toHaveBeenCalled();
  key(doc);
  expect(second.hidePopover).toHaveBeenCalledOnce();
  useLayer(true, close);
  key(doc);
  expect(close).toHaveBeenCalledOnce();
  const dialog = Object.assign(new EventTarget(), {
    ownerDocument: doc, localName: "dialog", isConnected: true, matches: () => true, close: vi.fn(),
  });
  dialog.addEventListener("cancel", event => event.preventDefault());
  useLayerHistory({ current: dialog as unknown as HTMLElement }, true);
  expect(key(doc).defaultPrevented).toBe(false);
  closeLayer(openLayers(doc, true).next().value!);
  expect(dialog.close).not.toHaveBeenCalled();
  expect(first.hidePopover).not.toHaveBeenCalled();
  expect(closeAll).not.toHaveBeenCalled();
});
