import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Btn, Pill, SwitchItem } from "../src/client/components/living/primitives";
import { Tooltip } from "../src/client/components/living/Tooltip";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { mountReactDOM } from "./fixtures/react-dom";

it("a tooltip around a control named by text carries that text, never an object", () => {
  const markup = renderToStaticMarkup(createElement(Tooltip, { overflow: { text: "Friends", selector: ".lr-cap" },
    children: createElement(Btn, { icon: "chevron", title: { text: "Site settings" }, cap: { text: "Friends" }, disabled: true }) }));
  expect(markup).not.toContain("[object Object]");
  expect(markup).toContain('aria-label="Site settings"');
});

it("anchors inside a declared row and repositions an open neighbouring hint as the row comes and goes", async () => {
  const trigger = { left: 180, right: 200, top: 200, bottom: 220, width: 20, height: 20 };
  const bounds = { left: 0, right: 400, top: 240, bottom: 320 };
  let inside = false, present = false, top = 0;
  class Row {
    dataset = { tooltipControls: "true" };
    matches(selector: string) { return selector.split(",").some(part => part.trim() === "[data-tooltip-controls]"); }
    querySelector() { return null; }
    contains() { return inside; }
    getBoundingClientRect() { return bounds; }
    getClientRects() { return [bounds]; }
  }
  const row = new Row();
  const observer = class { observe() {} disconnect() {} };
  const view = Object.assign(new EventTarget(), {
    innerWidth: 400, innerHeight: 600, Element: Row, HTMLIFrameElement: class {},
    ResizeObserver: observer, IntersectionObserver: observer,
    requestAnimationFrame: (pick: () => void) => { pick(); return 1; }, cancelAnimationFrame: vi.fn(),
  });
  const page = Object.assign(new EventTarget(), { nodeType: 9, defaultView: view, documentElement: { dataset: {} }, body: {},
    querySelectorAll: (selector: string) => present && row.matches(selector) ? [row] : [],
  });
  const wrap = { ownerDocument: page, firstElementChild: { getBoundingClientRect: () => trigger },
    closest: (selector: string) => inside && row.matches(selector) ? row : null };
  let notify!: (records: { addedNodes: Row[]; removedNodes: Row[] }[]) => void;
  vi.stubGlobal("MutationObserver", class extends observer {
    constructor(private readonly callback: typeof notify) { super(); }
    observe(_target?: unknown, options?: MutationObserverInit) { if (options?.childList) notify = this.callback; }
  });
  vi.stubGlobal("window", Object.assign(view, { document: page }));
  vi.stubGlobal("document", page);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument: page });
  const root = createRoot(container as unknown as HTMLElement);
  function Hint() {
    const hint = Tooltip({ text: "Hint", autoOpen: true, place: "below", children: createElement("button") });
    hint.props.ref.current = wrap;
    top = hint.props.children[1].props.style.top;
    return null;
  }
  const showRow = (show: boolean) => act(() => {
    present = show;
    notify([{ addedNodes: show ? [row] : [], removedNodes: show ? [] : [row] }]);
  });
  try {
    await act(() => root.render(createElement(Hint)));
    const gap = top - trigger.bottom;
    expect(gap).toBeGreaterThan(0);
    await showRow(true);
    expect(top).toBeLessThan(trigger.top);
    await showRow(false);
    expect(top).toBe(trigger.bottom + gap);
    inside = true;
    Object.assign(trigger, { top: 260, bottom: 280 });
    await showRow(true);
    expect(top).toBe(bounds.bottom + gap);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("measures and positions the popover synchronously before paint without jumping from (0,0)", async () => {
  const { container, root } = mountReactDOM();
  const page = container.ownerDocument!;
  const observer = class { observe() {} disconnect() {} };
  let popoverOpen = false;
  const events: string[] = [];
  const tipStyles = new Map<string, string>();
  const showPopover = vi.fn(() => { popoverOpen = true; events.push("showPopover"); });
  const view = Object.assign(new EventTarget(), {
    innerWidth: 640, innerHeight: 480, Element: class {}, HTMLIFrameElement: class {},
    ResizeObserver: observer, IntersectionObserver: observer,
    getComputedStyle: () => ({ borderLeftWidth: "1.5px", visibility: "visible", opacity: "1" }),
    requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn(),
  });
  Object.assign(page, { defaultView: view, body: container, querySelectorAll: () => [] });
  Object.assign(page.documentElement!, { dataset: {} });
  vi.stubGlobal("window", Object.assign(view, { document: page }));
  vi.stubGlobal("MutationObserver", observer);
  const create = vi.mocked(page.createElement).getMockImplementation()!;
  vi.mocked(page.createElement).mockImplementation(tag => {
    const node = create(tag);
    if (tag === "span") {
      Object.defineProperties(node, {
        offsetWidth: { get: () => popoverOpen ? 140 : 0, configurable: true },
        offsetHeight: { get: () => popoverOpen ? 34 : 0, configurable: true },
      });
      Object.assign(node, {
        showPopover,
        hidePopover: vi.fn(() => { popoverOpen = false; }),
        matches: (selector: string) => selector === ":popover-open" && popoverOpen,
        getBoundingClientRect: () => ({ left: 200, right: 240, top: 180, bottom: 210, width: 40, height: 30 }),
        style: {
          left: "",
          top: "",
          setProperty(name: string, value: string) {
            if (popoverOpen && (name === "--tooltip-left" || name === "--tooltip-top")) events.push(`${name}=${value}`);
            tipStyles.set(name, value);
          },
        },
      });
    } else if (tag === "button") {
      Object.assign(node, {
        getBoundingClientRect: () => ({ left: 200, right: 240, top: 180, bottom: 210, width: 40, height: 30 }),
      });
    }
    return node;
  });
  try {
    await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(Tooltip, { text: "Compact hint", autoOpen: true, place: "above", children: createElement("button", null, "Go") }))));
    expect(showPopover).toHaveBeenCalledOnce();
    expect(events.slice(0, 3)).toEqual(["showPopover", "--tooltip-left=150px", "--tooltip-top=138px"]);
    expect(tipStyles.get("--tooltip-left")).toBe("150px");
    expect(tipStyles.get("--tooltip-top")).toBe("138px");
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each(["browser", "integrated"])("keeps a visible %s trigger's hint open until Escape and closed on Space or Enter", async surface => {
  const { container, root } = mountReactDOM();
  const page = container.ownerDocument!;
  const observer = class { observe() {} disconnect() {} };
  const view = Object.assign(new EventTarget(), {
    document: page,
    innerWidth: 640, innerHeight: 480, Element: class {}, HTMLIFrameElement: class {},
    ResizeObserver: observer, IntersectionObserver: observer,
    getComputedStyle: () => ({ borderLeftWidth: "1.5px", visibility: "visible", opacity: "1",
      getPropertyValue: (key: string) => key === "--native-caption-height" ? "58px" : "0ms" }),
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; }, cancelAnimationFrame: vi.fn(),
    setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  Object.assign(page, { defaultView: view, body: container, querySelectorAll: () => [] });
  Object.assign(page.documentElement!, { dataset: { piikNativeWindow: surface } });
  vi.stubGlobal("window", view);
  vi.stubGlobal("MutationObserver", observer);
  const create = vi.mocked(page.createElement).getMockImplementation()!;
  vi.mocked(page.createElement).mockImplementation(tag => {
    const node = create(tag);
    let open = false;
    const top = surface === "integrated" ? 19 : 180;
    const rect = () => ({ left: 200, right: 240, top, bottom: top + 30, width: 40, height: 30 });
    Object.assign(node, {
      isConnected: true,
      getBoundingClientRect: rect,
      showPopover: () => { open = true; },
      hidePopover: () => { open = false; },
      matches: (selector: string) => selector.split(",").some(part => part.trim() === ":popover-open") && open,
    });
    return node;
  });
  let lastWrapProps: Record<string, unknown> = {};
  function Harness() {
    const el = Tooltip({ text: "Shortcut hint", children: createElement("button", null, "Run") });
    lastWrapProps = el.props as Record<string, unknown>;
    return el;
  }
  try {
    await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(Harness))));
    expect(lastWrapProps.onKeyDown).toBeUndefined();
    const wrap = container.getElementsByTagName("span")[0];
    const button = container.getElementsByTagName("button")[0];
    Object.assign(button, { matches: (s: string) => s === ":focus-visible" });
    await act(() => (lastWrapProps.onFocus as (event: unknown) => void)({ target: button, currentTarget: wrap }));
    expect(wrap.getAttribute("class")).toContain("is-focus-open");

    await act(() => {
      view.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape", isComposing: false }));
    });
    expect(wrap.getAttribute("class")).not.toContain("is-focus-open");
    // Pressing Space or Enter while focus stays on the button must not reopen the tooltip.
    expect(lastWrapProps.onKeyDown).toBeUndefined();
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("prunes redundant tooltips on visible Btn, default Pill, and enabled SwitchItem", () => {
  const btnHtml = renderToStaticMarkup(createElement(Btn, { icon: "play", title: { text: "Play" }, cap: { text: "Play" }, textTooltip: true }));
  expect(btnHtml).not.toContain("lr-comic-tip");
  const btnWithShortcut = renderToStaticMarkup(createElement(Btn, { icon: "speaker", title: { text: "Mute" }, cap: { text: "Mute" }, shortcutLabel: "M", textTooltip: true }));
  expect(btnWithShortcut).toContain("lr-comic-tip");

  const defaultPill = renderToStaticMarkup(createElement(Pill, { icon: "help", label: "Offline" }));
  expect(defaultPill).not.toContain("lr-comic-tip");
  expect(defaultPill).toContain('<span class="lr-pill">');
  const detailPill = renderToStaticMarkup(createElement(Pill, { icon: "help", label: "Offline", detail: "Reconnecting to host" }));
  expect(detailPill).toContain("lr-comic-tip");
  expect(detailPill).toContain('<button type="button" class="lr-pill"');

  const enabledSwitch = renderToStaticMarkup(createElement(SwitchItem, { checked: true, label: "System audio", onChange: () => {} }));
  expect(enabledSwitch).not.toContain("lr-comic-tip");
  const lockedSwitch = renderToStaticMarkup(createElement(SwitchItem, { checked: false, label: "System audio", locked: true, note: "Disabled by host", onChange: () => {} }));
  expect(lockedSwitch).toContain("lr-comic-tip");
});
