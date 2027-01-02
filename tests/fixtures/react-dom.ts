import { createRoot } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { vi } from "vitest";

export function mountReactDOM() {
  const page = new DOMImplementation().createDocument("http://www.w3.org/1999/xhtml", "div");
  Object.assign(page, { dispatchEvent: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const create = page.createElement.bind(page);
  const createNS = page.createElementNS.bind(page);
  const element = { scrollIntoView() {}, focus() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getAnimations: () => [], closest: () => null, contains: () => false, blur() {}, showPopover() {}, hidePopover() {}, matches: () => false, style: { setProperty() {} } };
  vi.spyOn(page, "createElement").mockImplementation(name => {
    const node = Object.assign(create(name), element, { addEventListener: vi.fn() });
    if (name === "select") Object.defineProperty(node, "options", {
      get: () => Array.from(node.getElementsByTagName("option"), option =>
        Object.assign(option, { value: option.getAttribute("value") })),
    });
    return node;
  });
  vi.spyOn(page, "createElementNS").mockImplementation((ns, name) => Object.assign(createNS(ns, name), element));
  const listen = vi.fn(), container = Object.assign(page.documentElement!, { addEventListener: listen });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { document: page, HTMLIFrameElement: class {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), setInterval, clearInterval }));
  vi.stubGlobal("document", page);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container as unknown as HTMLElement);
  const dispatch = (type: "click" | "toggle" | "change" | "submit" | "invalid" | "cancel" | "pointerdown" | "pointerup" | "pointercancel" | "pointermove" | "pointerout" | "keydown" | "focusin" | "focusout" | "scroll",
    target: unknown, key?: string, extra?: { keyCode: number } | { relatedTarget: unknown }
      | (Pick<PointerEvent, "clientX" | "clientY" | "pointerId"> & { pointerType?: string })) => {
    const event = { type, target, key, button: 0, ...extra };
    // React delegates portal events from the portal container before the root.
    let node = target as Node | null;
    while (node && node !== container as unknown as Node) {
      const listener = vi.mocked(node.addEventListener)?.mock?.calls.find(([name, , capture]) => name === type && !capture)?.[1];
      if (listener) {
        (listener as (event: object) => void)(event);
        return;
      }
      node = node.parentNode;
    }
    const listener = listen.mock.calls.find(([name, , capture]) => name === type && !capture)![1];
    listener(event);
  };
  return { container, root, dispatch };
}
