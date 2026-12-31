import { act, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { locales } from "../src/client/locales";
import controls from "../src/client/ui/window-controls.json";
import { surfaceViewport } from "../src/client/ui/window-appearance";
import { setCopy } from "../src/client/ui/copy";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { ChannelSettingsDialog } from "../src/client/channel/components/ChannelSettingsDialog";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

test.each([
  { native: "integrated", fullscreen: false, top: 0, expectedTop: controls.height },
  { native: "system", fullscreen: false, top: 0, expectedTop: 0 },
  { native: "integrated", fullscreen: false, top: 20, expectedTop: controls.height },
  { native: "integrated", fullscreen: true, top: 20, expectedTop: 20 },
])("surface bounds use the displaying $native document at offset $top (fullscreen=$fullscreen)", value => {
  const document = {
    documentElement: { dataset: { piikNativeWindow: value.native } },
    fullscreenElement: value.fullscreen ? {} : null,
    defaultView: {
      innerWidth: 900, innerHeight: 650,
      visualViewport: { offsetLeft: 10, offsetTop: value.top, width: 640, height: 400 },
      getComputedStyle: () => ({ getPropertyValue: () => `${controls.height}px` }),
    },
  } as unknown as Document;
  expect(surfaceViewport(document)).toEqual({
    left: 10, top: value.expectedTop, width: 640, height: value.top + 400 - value.expectedTop,
    right: 650, bottom: value.top + 400,
  });
});

test("native appearance follows the selected locale when the document language changes", async () => {
  const messages: Array<{ kind: string; language?: string }> = [];
  const root = { lang: "en", dataset: { theme: "light" }, style: { setProperty: vi.fn() } };
  let changed: () => void = () => {};
  vi.stubGlobal("window", { piikNativeWindow: "integrated", addEventListener: vi.fn(), ipc: {
    postMessage: (message: string) => messages.push(JSON.parse(message)),
  } });
  vi.stubGlobal("document", { documentElement: root, querySelectorAll: () => [], addEventListener: vi.fn() });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("MutationObserver", class {
    constructor(callback: () => void) { changed = callback; }
    observe() {}
  });
  vi.stubGlobal("addEventListener", vi.fn());
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => callback());
  await import("../src/client/ui/native-window");
  expect(root.style.setProperty).toHaveBeenCalledWith("--native-caption-height", `${controls.height}px`);
  expect(root.style.setProperty).toHaveBeenCalledWith("--native-caption-width", `${controls.width}px`);
  for (const [language, locale] of Object.entries(locales)) {
    root.lang = locale.tag;
    changed();
    expect(messages.filter(message => message.kind === "appearance").at(-1)?.language).toBe(language);
    expect(Object.keys(controls.labels[language as keyof typeof controls.labels]).sort())
      .toEqual(Object.keys(controls.labels.en).sort());
  }
});

test("standalone App captions follow their document's modal material without integrated geometry", async () => {
  const messages: unknown[] = [];
  const root = { lang: "en", dataset: { theme: "dark" } as Record<string, string>, style: { setProperty: vi.fn() } };
  let dialogs: string[] = [];
  let changed: () => void = () => {};
  vi.stubGlobal("location", new URL("https://piik.test/app"));
  vi.stubGlobal("navigator", { language: "en-US" });
  vi.stubGlobal("window", { piikNativeWindow: "system", addEventListener: vi.fn(), ipc: {
    postMessage: (message: string) => messages.push(JSON.parse(message)),
  } });
  vi.stubGlobal("document", { documentElement: root,
    querySelectorAll: () => dialogs.map(material => ({ getAttribute: () => material })),
  });
  vi.stubGlobal("MutationObserver", class {
    constructor(callback: () => void) { changed = callback; }
    observe() {}
  });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => callback());
  await import("../src/client/ui/native-window");
  expect(root.dataset.piikNativeWindow).toBe("system");
  expect(root.style.setProperty).toHaveBeenCalledExactlyOnceWith("--native-caption-height", `${controls.height}px`);
  expect(messages).toEqual([{ kind: "appearance", theme: "dark", language: "en", material: null }]);
  root.dataset.theme = "light";
  changed();
  expect(messages.at(-1)).toEqual({ kind: "appearance", theme: "light", language: "en", material: null });
  dialogs = ["surface"];
  changed();
  expect(messages.at(-1)).toEqual({ kind: "appearance", theme: "light", language: "en", material: "surface" });
  dialogs.push("image");
  changed();
  expect(messages.at(-1)).toEqual({ kind: "appearance", theme: "light", language: "en", material: "image" });
  root.dataset.theme = "dark";
  root.lang = "zh";
  changed();
  expect(messages.at(-1)).toEqual({ kind: "appearance", theme: "dark", language: "zh", material: "image" });
  dialogs.pop();
  changed();
  expect(messages.at(-1)).toEqual({ kind: "appearance", theme: "dark", language: "zh", material: "surface" });
  dialogs = [];
  changed();
  expect(messages.at(-1)).toEqual({ kind: "appearance", theme: "dark", language: "zh", material: null });
  const count = messages.length;
  changed();
  expect(messages).toHaveLength(count);
  expect(messages.every(message => (message as { kind: string }).kind === "appearance")).toBe(true);
});

test("a press on the integrated bar asks the host to move the window, and never from a control", async () => {
  const messages: Array<{ kind: string }> = [];
  const listeners = new Map<string, (event: unknown) => void>();
  class FakeElement {
    constructor(private readonly inside: { bar?: boolean; control?: boolean }) {}
    closest(selector: string) { return (selector.startsWith(".c3-site-bar") ? this.inside.bar : this.inside.control) ? this : null; }
  }
  const page = { documentElement: { lang: "en", dataset: { theme: "light" }, style: { setProperty: vi.fn() } },
    querySelectorAll: () => [], addEventListener: vi.fn(), fullscreenElement: null as unknown };
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("window", { piikNativeWindow: "integrated", addEventListener: vi.fn(), ipc: {
    postMessage: (message: string) => messages.push(JSON.parse(message)),
  } });
  vi.stubGlobal("document", page);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("MutationObserver", class { observe() {} });
  vi.stubGlobal("addEventListener", (type: string, listener: (event: unknown) => void) => listeners.set(type, listener));
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => callback());
  await import("../src/client/ui/native-window");
  const press = (inside: { bar?: boolean; control?: boolean }, detail = 1, button = 0, type = "mousedown") => {
    const event = { type, button, detail, target: new FakeElement(inside), preventDefault: vi.fn() };
    listeners.get(type)!(event);
    return event.preventDefault.mock.calls.length;
  };
  const asked = () => messages.filter(message => message.kind !== "appearance" && message.kind !== "header");
  expect(press({ bar: true })).toBe(1);
  expect(press({ bar: true }, 2)).toBe(1);
  expect(asked()).toEqual([{ kind: "drag" }, { kind: "maximize" }]);
  // A control in the bar keeps its press, and so do the page below the bar, other buttons and a third click.
  for (const ignored of [press({ bar: true, control: true }), press({}), press({ bar: true }, 1, 2), press({ bar: true }, 3)]) expect(ignored).toBe(0);
  const menu = (inside: { bar?: boolean; control?: boolean }, button = 2) => press(inside, 0, button, "contextmenu");
  expect(menu({ bar: true })).toBe(1);
  expect(asked().at(-1)).toEqual({ kind: "systemmenu" });
  expect(menu({ bar: true, control: true })).toBe(0);
  expect(menu({})).toBe(0);
  expect(menu({ bar: true }, 0)).toBe(0);
  page.fullscreenElement = {};
  expect(press({ bar: true })).toBe(0);
  expect(menu({ bar: true })).toBe(0);
  expect(asked()).toHaveLength(3);
});

test("integrated titlebar drag, maximize, system menu and touch work while a modal dialog is open using live geometry", async () => {
  const messages: Array<{ kind: string; dx?: number; dy?: number }> = [];
  const registered: Array<{ type: string; capture: boolean; listener: (event: unknown) => void }> = [];
  const captionWidth = controls.width + 34;
  const captionHeight = controls.height + 6;
  const headerRect = { left: 10, top: 0, right: 990, bottom: captionHeight + 12, width: 980, height: captionHeight + 12 };
  const modalRect = { left: 200, top: captionHeight + 20, right: 780, bottom: 520, width: 580, height: 420 };
  class FakeElement {
    constructor(readonly rect: typeof headerRect, readonly material?: string) {}
    getBoundingClientRect() { return this.rect; }
    getAttribute(name: string) { return name === "data-modal-material" ? this.material ?? null : null; }
    closest() { return null; }
    addEventListener = vi.fn();
    setPointerCapture = vi.fn();
  }
  const header = new FakeElement(headerRect);
  const modal = new FakeElement(modalRect, "surface");
  let modals: FakeElement[] = [modal];
  const root = { lang: "en", dataset: { theme: "light" }, style: { setProperty: vi.fn() } };
  const page = {
    documentElement: root,
    fullscreenElement: null as unknown,
    addEventListener: vi.fn(),
    querySelectorAll: (selector: string) => selector.startsWith("dialog:modal") ? modals : [header],
  };
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("innerHeight", 760);
  vi.stubGlobal("devicePixelRatio", 2);
  vi.stubGlobal("getComputedStyle", (target: unknown) => target === root
    ? { getPropertyValue: (name: string) => name === "--native-caption-width" ? `${captionWidth}px` : `${captionHeight}px` }
    : { visibility: "visible" });
  vi.stubGlobal("window", { piikNativeWindow: "integrated", addEventListener: vi.fn(), ipc: {
    postMessage: (message: string) => messages.push(JSON.parse(message)),
  } });
  vi.stubGlobal("document", page);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("MutationObserver", class { observe() {} });
  vi.stubGlobal("addEventListener", (type: string, listener: (event: unknown) => void, options?: boolean | AddEventListenerOptions) => {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    registered.push({ type, capture, listener });
  });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => callback());
  await import("../src/client/ui/native-window");

  expect(registered.find(entry => entry.type === "mousedown")?.capture).toBe(true);
  expect(registered.find(entry => entry.type === "contextmenu")?.capture).toBe(true);
  expect(registered.find(entry => entry.type === "pointerdown")?.capture).toBe(true);

  const fire = (type: string, event: Record<string, unknown>) => {
    const payload = { type, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(), target: modal, ...event };
    for (const entry of registered) if (entry.type === type) entry.listener(payload);
    return payload;
  };
  const gestures = () => messages.filter(message => message.kind !== "appearance" && message.kind !== "header");

  const drag = fire("mousedown", { button: 0, detail: 1, clientX: 120, clientY: captionHeight - 4 });
  expect(drag.preventDefault).toHaveBeenCalledOnce();
  expect(drag.stopImmediatePropagation).toHaveBeenCalledOnce();
  const max = fire("mousedown", { button: 0, detail: 2, clientX: 300, clientY: 16 });
  expect(max.preventDefault).toHaveBeenCalledOnce();
  expect(max.stopImmediatePropagation).toHaveBeenCalledOnce();
  const sys = fire("contextmenu", { button: 2, detail: 0, clientX: 400, clientY: 20 });
  expect(sys.preventDefault).toHaveBeenCalledOnce();
  expect(sys.stopImmediatePropagation).toHaveBeenCalledOnce();
  expect(gestures()).toEqual([{ kind: "drag" }, { kind: "maximize" }, { kind: "systemmenu" }]);

  // Inside the caption controls strip, inside the modal dialog, below the caption strip,
  // or targeting a top-layer popover/child overflowing into the caption strip are ignored.
  const popover = new FakeElement({ left: 80, top: 0, right: 260, bottom: 200, width: 180, height: 200 });
  for (const ignored of [
    fire("mousedown", { button: 0, detail: 1, clientX: headerRect.right - captionWidth, clientY: 20 }),
    fire("mousedown", { button: 0, detail: 1, clientX: 300, clientY: captionHeight + 2 }),
    fire("mousedown", { button: 0, detail: 1, clientX: 300, clientY: modalRect.top + 10 }),
    fire("mousedown", { button: 0, detail: 1, clientX: 120, clientY: 20, target: popover }),
    fire("pointerdown", { isTrusted: true, isPrimary: true, button: 0, pointerType: "touch", pointerId: 6, clientX: 120, clientY: 20, target: popover }),
    fire("contextmenu", { button: 0, detail: 0, clientX: 120, clientY: 20 }),
  ]) {
    expect(ignored.preventDefault).not.toHaveBeenCalled();
    expect(ignored.stopImmediatePropagation).not.toHaveBeenCalled();
  }

  // Touch drag on the titlebar moves the window while the modal is open and stops on pointerup.
  const down = fire("pointerdown", { isTrusted: true, isPrimary: true, button: 0, pointerType: "touch", pointerId: 7, clientX: 100, clientY: 20 });
  expect(down.preventDefault).toHaveBeenCalledOnce();
  expect(down.stopImmediatePropagation).toHaveBeenCalledOnce();
  expect(modal.setPointerCapture).toHaveBeenCalledWith(7);
  const move = fire("pointermove", { pointerId: 7, clientX: 115, clientY: 25 });
  expect(move.stopImmediatePropagation).toHaveBeenCalledOnce();
  const up = fire("pointerup", { pointerId: 7, clientX: 120, clientY: 25 });
  expect(up.stopImmediatePropagation).toHaveBeenCalledOnce();
  fire("pointermove", { pointerId: 7, clientX: 150, clientY: 40 });
  expect(gestures().slice(3)).toEqual([
    { kind: "captionmove", dx: 30, dy: 10 },
    { kind: "captionmove", dx: 40, dy: 10 },
  ]);

  // Beside a sheet that holds the page, the bar is out of reach and its press lands on the page itself.
  expect(fire("mousedown", { button: 0, detail: 1, clientX: 120, clientY: 20, target: root }).preventDefault).toHaveBeenCalledOnce();

  // Fullscreen disables modal titlebar gestures too.
  page.fullscreenElement = {};
  expect(fire("mousedown", { button: 0, detail: 1, clientX: 120, clientY: 20 }).preventDefault).not.toHaveBeenCalled();
  expect(fire("pointerdown", { isTrusted: true, isPrimary: true, button: 0, pointerType: "touch", pointerId: 8, clientX: 100, clientY: 20 }).preventDefault).not.toHaveBeenCalled();
  modals = [];
});

test("dismissOnBackdrop dialogs keep closerequest in integrated mode and never dismiss from the titlebar strip", async () => {
  setCopy({ lang: "en" });
  const { mountReactDOM } = await import("./fixtures/react-dom");
  const dom = mountReactDOM();
  const page = document;
  const captionHeight = controls.height + 8;
  const view = {
    piikNativeWindow: "integrated" as const,
    HTMLIFrameElement: class {},
    innerWidth: 960,
    innerHeight: 720,
    visualViewport: { offsetLeft: 0, offsetTop: 0, width: 960, height: 720, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    getComputedStyle: () => ({ getPropertyValue: () => `${captionHeight}px` }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  Object.assign(page, { body: dom.container, defaultView: view, fullscreenElement: null });
  Object.assign(page.documentElement!, { dataset: { piikNativeWindow: "integrated" } });
  Object.assign(window, view, { document: page });
  const dialogRect = { left: 160, top: captionHeight + 24, right: 800, bottom: 640, width: 640, height: 552 };
  const close = vi.fn();
  const create = vi.mocked(page.createElement).getMockImplementation()!;
  vi.mocked(page.createElement).mockImplementation(tag => {
    const node = create(tag);
    if (tag === "dialog") {
      const dialog = node as unknown as HTMLDialogElement & { closedBy?: string };
      Object.assign(node, {
        open: false,
        closedBy: "closerequest",
        getBoundingClientRect: () => dialogRect,
        showModal() { dialog.open = true; },
        close() { dialog.open = false; close(); },
      });
    }
    return node;
  });
  const onClose = vi.fn();
  const firePointer = (dialog: Element, type: "pointerdown" | "pointerup", clientX: number, clientY: number, pointerId = 1) => {
    const calls = vi.mocked((dom.container as unknown as { addEventListener: ReturnType<typeof vi.fn> }).addEventListener).mock.calls;
    const listener = calls.find(([name, , capture]) => name === type && !capture)?.[1] as ((event: object) => void) | undefined;
    listener?.({ type, target: dialog, currentTarget: dialog, clientX, clientY, pointerId, button: 0 });
  };
  try {
    await act(async () => dom.root.render(createElement(
      SurfaceDocument.Provider,
      { value: page as unknown as Document },
      createElement(ChannelSettingsDialog, {
        title: "Preview",
        material: "image",
        dismissOnBackdrop: true,
        onClose,
        children: createElement("p", null, "Body"),
      }),
    )));
    const dialog = dom.container.getElementsByTagName("dialog")[0]!;
    expect(dialog.getAttribute("closedby")).toBe("closerequest");

    // Clicking or dragging inside the integrated titlebar strip must never dismiss the dialog.
    await act(() => {
      firePointer(dialog, "pointerdown", 240, captionHeight - 2, 11);
      firePointer(dialog, "pointerup", 240, captionHeight - 2, 11);
    });
    expect(close).not.toHaveBeenCalled();

    // Clicking inside the dialog box itself must not dismiss.
    await act(() => {
      firePointer(dialog, "pointerdown", 300, dialogRect.top + 30, 12);
      firePointer(dialog, "pointerup", 300, dialogRect.top + 30, 12);
    });
    expect(close).not.toHaveBeenCalled();

    // Clicking the backdrop below the integrated titlebar strip still dismisses even when HTMLDialogElement supports closedBy.
    await act(() => {
      firePointer(dialog, "pointerdown", 40, captionHeight + 40, 13);
      firePointer(dialog, "pointerup", 40, captionHeight + 40, 13);
    });
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await act(() => dom.root.unmount());
  }
});
