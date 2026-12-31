import { afterEach, describe, expect, it, vi } from "vitest";
import { useAnchoredPopover } from "../src/client/components/living/use-anchored-popover";

const hooks = vi.hoisted(() => ({ effects: [] as (() => void)[] }));
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
  useLayoutEffect: (effect: () => (() => void) | undefined) => {
    const cleanup = effect();
    if (cleanup) hooks.effects.push(cleanup);
  },
}));
vi.mock("../src/client/ui/panel-window", () => ({ useSurfaceDocument: () => undefined }));

afterEach(() => {
  for (const cleanup of hooks.effects.splice(0).reverse()) cleanup();
  vi.unstubAllGlobals();
});

function surface({ native = false, anchorTop = 600, startsOpen = true, centered = false, phoneSheet = false } = {}) {
  const frame = new Map<number, FrameRequestCallback>();
  let sequence = 0, visible = true, open = startsOpen;
  const field = {};
  const opener = { checkVisibility: () => true, focus: vi.fn() };
  const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetLeft: 0, offsetTop: 0 });
  const view = Object.assign(new EventTarget(), {
    visualViewport: viewport, innerWidth: 390, innerHeight: 844,
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ direction: "ltr", getPropertyValue: () => "58px" }),
    requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => { frame.set(++sequence, callback); return sequence; }),
    cancelAnimationFrame: (id: number) => { frame.delete(id); },
  });
  const owner = { defaultView: view, body: {}, documentElement: { dataset: { piikNativeWindow: native ? "integrated" : undefined } }, activeElement: null as unknown };
  const anchor = {
    getBoundingClientRect: () => ({ left: 40, right: 350, top: anchorTop, bottom: anchorTop + 50, width: 310, height: 50 }),
    getClientRects: () => visible ? [{}] : [],
    closest: () => null,
  };
  const style = Object.defineProperty({} as Record<string, string>, "setProperty",
    { value(this: Record<string, string>, name: string, value: string) { this[name] = value; } });
  const hidePopover = vi.fn(() => { open = false; });
  const menu = Object.assign(new EventTarget(), {
    ownerDocument: owner, style, classList: { toggle: vi.fn() }, scrollHeight: 700, offsetWidth: 300,
    closest: () => ({ querySelector: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: 49 }) }) }),
    contains: (element: unknown) => element === field, toggleAttribute: vi.fn(),
    // The oldest browsers at the door know no newer pseudo-class, and throw for one.
    matches: (selector: string) => {
      if (selector !== ":popover-open") throw new SyntaxError(selector);
      return open;
    }, hidePopover,
  });
  Object.defineProperty(menu, "offsetHeight", { get: () => Math.min(700, parseFloat(style.maxHeight) || 700) });
  useAnchoredPopover({ current: anchor as unknown as HTMLElement }, { current: menu as unknown as HTMLElement }, {
    phoneSheet,
    ...(centered ? { side: "viewport" as const, maxHeight: 560 } : {}),
    returnFocus: () => opener as unknown as HTMLElement,
  });
  const show = () => {
    menu.dispatchEvent(Object.assign(new Event("beforetoggle"), { newState: "open" }));
    open = true;
    menu.dispatchEvent(new Event("toggle"));
  };
  const close = (destination: unknown) => {
    menu.dispatchEvent(Object.assign(new Event("beforetoggle"), { newState: "closed" }));
    hidePopover();
    owner.activeElement = destination;
    menu.dispatchEvent(new Event("toggle"));
  };
  const resize = (height: number) => {
    viewport.height = height;
    viewport.dispatchEvent(new Event("resize"));
    for (const [id, callback] of [...frame]) { frame.delete(id); callback(0); }
  };
  return { owner, field, menu, style, hidePopover, resize, show, close, opener, frame, removeAnchor: () => { visible = false; } };
}

describe("Anchored popover input ownership", () => {
  it("keeps the room header visible above a phone sheet when the keyboard opens", () => {
    const current = surface({ centered: true, phoneSheet: true });
    expect(current.style).toMatchObject({ width: "390px", left: "0px", top: "284px" });
    current.resize(400);
    expect(current.style).toMatchObject({ maxHeight: "351px", top: "49px" });
  });

  it("gives a task's surface the task dialogs' place below the native caption", () => {
    const current = surface({ native: true, anchorTop: 5, centered: true });
    expect(current.style).toMatchObject({ insetBlock: "58px 0px", "--dialog-available-height": "786px" });
    current.resize(400);
    expect(current.style).toMatchObject({ insetBlock: "58px 444px", "--dialog-available-height": "342px" });
  });

  it("tracks viewport movement only while open and cancels pending placement on close", () => {
    const current = surface({ startsOpen: false });
    const view = current.owner.defaultView;
    const move = () => {
      for (const target of [view, view.visualViewport]) {
        target.dispatchEvent(new Event("resize"));
        target.dispatchEvent(new Event("scroll"));
      }
    };
    move();
    expect(view.requestAnimationFrame).not.toHaveBeenCalled();

    current.show();
    view.requestAnimationFrame.mockClear();
    move();
    expect(view.requestAnimationFrame).toHaveBeenCalled();
    expect(current.frame.size).toBe(1);

    current.close(current.owner.body);
    expect(current.frame.size).toBe(0);
    view.requestAnimationFrame.mockClear();
    move();
    expect(view.requestAnimationFrame).not.toHaveBeenCalled();

    current.show();
    current.resize(800);
    expect(current.style.maxHeight).toBe("784px");
  });

  it("returns a nested menu to its actual opener when native close leaves focus on the body", () => {
    const current = surface();
    current.owner.activeElement = current.field;
    current.close(current.owner.body);
    expect(current.opener.focus).toHaveBeenCalledOnce();
    const other = surface();
    other.owner.activeElement = other.field;
    other.close({});
    expect(other.opener.focus).not.toHaveBeenCalled();
  });

  it("keeps a native caption anchor visible while placing its menu below the caption", () => {
    const current = surface({ native: true, anchorTop: 5 });
    expect(current.hidePopover).not.toHaveBeenCalled();
    expect(parseFloat(current.style.top!)).toBe(66);

    current.owner.defaultView.visualViewport.offsetTop = 60;
    current.resize(784);
    expect(current.hidePopover).toHaveBeenCalledOnce();
  });

  it("keeps an active editor open and inside the keyboard viewport", () => {
    const current = surface();
    current.owner.activeElement = current.field;
    current.resize(320);
    expect(current.hidePopover).not.toHaveBeenCalled();
    expect(current.owner.activeElement).toBe(current.field);
    expect(parseFloat(current.style.top!)).toBeGreaterThanOrEqual(8);
    expect(parseFloat(current.style.top!) + parseFloat(current.style.maxHeight!)).toBeLessThanOrEqual(312);

    current.removeAnchor();
    current.resize(320);
    expect(current.hidePopover).toHaveBeenCalledOnce();
  });

  it("still dismisses an inactive menu whose anchor leaves view", () => {
    const current = surface();
    current.resize(320);
    expect(current.hidePopover).toHaveBeenCalledOnce();
  });
});
