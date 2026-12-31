import { act, createElement, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelSettingsDialog } from "../src/client/channel/components/ChannelSettingsDialog";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { setCopy } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const isOpen = (dialog: Element) => dialog.matches(":modal, :popover-open");

function setupDialogDom(surfaceDuration: () => string) {
  const { root, container, dispatch } = mountReactDOM();
  const page = container.ownerDocument!;
  const view = Object.assign(new EventTarget(), {
    innerWidth: 1120,
    innerHeight: 760,
    HTMLIFrameElement: class {},
    performance,
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({
      getPropertyValue: (name: string) => name === "--motion-surface" ? surfaceDuration() : "",
      borderBlockEndWidth: "0px",
      borderInlineEndWidth: "0px",
      borderEndEndRadius: "0px",
    }),
  });
  Object.assign(page, {
    body: container,
    defaultView: view,
    hasFocus: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  Object.assign(page.documentElement!, { dataset: {} });
  vi.stubGlobal("window", Object.assign(view, { document: page }));
  vi.stubGlobal("document", page);
  vi.stubGlobal("history", { state: null, pushState: vi.fn(), replaceState: vi.fn(), back: vi.fn() });
  const create = vi.mocked(page.createElement).getMockImplementation()!;
  vi.mocked(page.createElement).mockImplementation(tag => {
    const node = create(tag);
    Object.assign(node, {
      children: [],
      scrollTop: 0,
      querySelector: (selector: string) => selector === "button" ? node.getElementsByTagName("button")[0] ?? null : null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ width: 320, height: 700, left: 800, top: 60, right: 1120, bottom: 760 }),
    });
    if (tag === "dialog") {
      let shown = "";
      Object.assign(node, { isConnected: true,
        showModal() { shown = ":modal"; }, close() { shown = ""; }, showPopover() { shown = ":popover-open"; }, hidePopover() { shown = ""; },
        matches: (selector: string) => !!shown && selector.includes(shown),
        contains: (other: Node | null) => { while (other && other !== node as unknown as Node) other = other.parentNode; return !!other; },
      });
      Object.defineProperty(node, "open", { get: () => shown === ":modal" });
    }
    return node;
  });
  const resize = (width: number) => { view.innerWidth = width; view.dispatchEvent(new Event("resize")); };
  /** A press or a focus the document hears, wherever it lands. */
  const reach = (type: "pointerdown" | "pointerup" | "focusin", target: { closest(selector: string): unknown }) => {
    for (const [name, listener, options] of vi.mocked(page.addEventListener).mock.calls) {
      if (name === type && !(options as AddEventListenerOptions).signal?.aborted) (listener as (event: object) => void)({ type, target, button: 0 });
    }
  };
  return { root, container, page, dispatch, reach, resize };
}

test("a nested dialog owns its pointer and cancel events without dismissing the parent sheet", async () => {
  const { root, page, container, dispatch, reach } = setupDialogDom(() => "0s");
  try {
    for (const reporting of [false, true]) await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(ChannelSettingsDialog, { title: "Start", sheet: true, dismissOnBackdrop: true, onClose: vi.fn(),
        children: reporting && createElement(ChannelSettingsDialog, { title: "Report", onClose: vi.fn(), children: "Report body" }) }))));
    const dialogs = Array.from(container.getElementsByTagName("dialog"));
    const report = dialogs.find(dialog => dialog.textContent?.includes("Report body"))!;
    const parent = dialogs.find(dialog => dialog !== report)!;
    expect(isOpen(parent) && isOpen(report)).toBe(true);
    const press = (target: { closest(selector: string): unknown }) => act(() => { reach("pointerdown", target); reach("pointerup", target); });
    await press({ closest: () => report });
    expect(isOpen(parent) && isOpen(report)).toBe(true);
    await act(() => dispatch("cancel", report));
    expect(isOpen(report)).toBe(false);
    expect(isOpen(parent)).toBe(true);
    await press({ closest: () => null });
    expect(isOpen(parent)).toBe(false);
  } finally { await act(() => root.unmount()); }
});

test("a press beside a sheet closes it on release and reaches the room, which only unsaved changes hold back", async () => {
  const { root, page, container, dispatch, reach, resize } = setupDialogDom(() => "0s");
  container.setAttribute("id", "root");
  const room = container as unknown as HTMLElement, onClose = vi.fn();
  const sheet = (saved: boolean) => act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
    createElement(ChannelSettingsDialog, { title: "Room", sheet: true, dismissOnBackdrop: saved, onClose, children: createElement("input") }))));
  try {
    await sheet(true);
    const dialog = container.getElementsByTagName("dialog")[0]!;
    const inside = { closest: () => dialog }, outside = Object.assign(page.createElement("button"), { closest: () => null });
    expect(dialog.matches(":modal")).toBe(false);
    // A slider's drag or a selection that starts in the sheet ends wherever the pointer is.
    await act(() => { reach("pointerdown", inside); reach("pointerup", outside); });
    expect(isOpen(dialog)).toBe(true);
    await sheet(false);
    expect(room.inert).toBe(true);
    await act(() => { reach("pointerdown", outside); reach("pointerup", outside); });
    expect(isOpen(dialog)).toBe(true);
    await sheet(true);
    expect(room.inert).toBe(false);
    // On a phone's width the sheet covers the room.
    await act(() => resize(390));
    expect(room.inert).toBe(true);
    await act(() => resize(1120));
    expect(room.inert).toBe(false);
    // The room makes way for the sheet, so what is pressed stays under the pointer until the release.
    await act(() => { reach("pointerdown", outside); reach("focusin", outside); });
    expect(isOpen(dialog)).toBe(true);
    await act(() => reach("pointerup", outside));
    expect(isOpen(dialog)).toBe(false);
    expect(onClose).toHaveBeenCalledExactlyOnceWith(true);
    // An empty part of the room takes no focus; its press leaves the sheet all the same. The close control does not.
    for (const [close, left] of [[() => { reach("pointerdown", outside); reach("pointerup", outside); }, true],
      [() => dispatch("cancel", container.getElementsByTagName("dialog")[0]!), false]] as const) {
      await act(() => root.render(null));
      onClose.mockClear();
      const opener = Object.assign(page.createElement("button"), { focus: vi.fn() });
      Object.assign(page, { activeElement: opener });
      await sheet(true);
      Object.assign(page, { activeElement: page.body });
      await act(close);
      expect(onClose).toHaveBeenCalledExactlyOnceWith(left);
      expect(opener.focus).toHaveBeenCalledTimes(left ? 0 : 1);
    }
  } finally { await act(() => root.unmount()); }
});

function PagedDrawerHarness({ initial = null }: { initial?: string | null }) {
  const [section, setSection] = useState<string | null>(initial);
  return createElement(ChannelSettingsDialog, {
    sheet: true,
    dismissOnBackdrop: true,
    title: "Personal settings",
    onClose: vi.fn(),
    subpage: {
      pageKey: section,
      title: section === "interface" ? "Interface" : section === "audio" ? "Audio" : undefined,
      onBack: () => setSection(null),
      render: active => createElement("div", { id: "subpage-body" }, active ? `panel:${active}` : "empty"),
    },
    children: createElement("div", null,
      createElement("button", { id: "row-interface", type: "button", onClick: () => setSection("interface") }, "Interface"),
      createElement("button", { id: "row-audio", type: "button", onClick: () => setSection("audio") }, "Audio"),
    ),
  });
}

test("returning from a shortcut removes autofocus from the hidden page heading", async () => {
  const { root, container, page, dispatch } = setupDialogDom(() => "0s");
  try {
    await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(PagedDrawerHarness, { initial: "audio" }))));
    const headings = () => Array.from(container.getElementsByTagName("h2"))
      .filter(el => el.hasAttribute("autofocus")).map(el => el.textContent);
    expect(headings()).toEqual(["Audio"]);
    await act(() => dispatch("cancel", container.getElementsByTagName("dialog")[0]));
    expect(headings()).toEqual(["Personal settings"]);
    await act(() => dispatch("click", page.getElementById("row-interface")!));
    expect(headings()).toEqual([]);
  } finally { await act(() => root.unmount()); }
});

test("Escape backs out of the active settings page before closing its sheet", async () => {
  const { root, container, page, dispatch } = setupDialogDom(() => "0s");
  try {
    await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(PagedDrawerHarness))));
    const dialog = container.getElementsByTagName("dialog")[0]!;
    const ask = () => act(() => { window.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" })); });
    await act(() => dispatch("click", page.getElementById("row-interface")!));
    expect(container.textContent).toContain("panel:interface");
    await ask();
    expect(isOpen(dialog)).toBe(true);
    expect(container.textContent).not.toContain("panel:interface");
    await ask();
    expect(isOpen(dialog)).toBe(false);
  } finally { await act(() => root.unmount()); }
});

test("paged sheet keeps root stationary, animates subpage exit, survives rapid re-entry, and collapses under reduced motion", async () => {
  setCopy({ lang: "en" });
  let motionSurface = "240ms";
  const { root, container, page, dispatch } = setupDialogDom(() => motionSurface);
  const byClass = (name: string) => Array.from(container.getElementsByTagName("div"))
    .find(el => el.getAttribute("class")?.split(" ").includes(name))!;

  try {
    await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(PagedDrawerHarness))));

    const rootLayer = byClass("c3-settings-root-layer");
    const subpageLayer = byClass("c3-settings-subpage-layer");
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("closed");
    expect(subpageLayer.hasAttribute("hidden")).toBe(true);
    expect(rootLayer.hasAttribute("inert")).toBe(false);

    // 1. Enter Interface subpage: root becomes inert while staying mounted, subpage opens and focuses Back.
    const backBtn = subpageLayer.getElementsByTagName("button")[0]!;
    const focusBack = vi.spyOn(backBtn, "focus");
    await act(() => dispatch("click", document.getElementById("row-interface")));
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("open");
    expect(subpageLayer.hasAttribute("hidden")).toBe(false);
    expect(rootLayer.hasAttribute("inert")).toBe(true);
    expect(document.getElementById("subpage-body")?.textContent).toBe("panel:interface");
    expect(focusBack).toHaveBeenCalled();

    // 2. Back starts animated closing while retaining departing content & making root interactive immediately.
    let finishFirstExit!: () => void;
    Object.assign(subpageLayer, {
      getAnimations: () => [{ finished: new Promise<void>(resolve => { finishFirstExit = resolve; }) }],
    });
    await act(() => dispatch("click", backBtn));
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("closing");
    expect(subpageLayer.hasAttribute("hidden")).toBe(false);
    expect(subpageLayer.hasAttribute("inert")).toBe(true);
    expect(rootLayer.hasAttribute("inert")).toBe(false);
    expect(document.getElementById("subpage-body")?.textContent).toBe("panel:interface");

    // 3. Rapid re-entry mid-exit into Audio: opens cleanly and ignores the stale exit promise.
    await act(() => dispatch("click", document.getElementById("row-audio")));
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("open");
    expect(document.getElementById("subpage-body")?.textContent).toBe("panel:audio");
    await act(async () => { finishFirstExit(); await Promise.resolve(); });
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("open");
    expect(subpageLayer.hasAttribute("hidden")).toBe(false);

    // 4. Normal exit finishes cleanly once animations settle.
    let finishSecondExit!: () => void;
    Object.assign(subpageLayer, {
      getAnimations: () => [{ finished: new Promise<void>(resolve => { finishSecondExit = resolve; }) }],
    });
    await act(() => dispatch("click", backBtn));
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("closing");
    await act(async () => { finishSecondExit(); await Promise.resolve(); });
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("closed");
    expect(subpageLayer.hasAttribute("hidden")).toBe(true);

    // 5. Reduced motion (--motion-surface: 0ms) closes instantaneously with no closing state.
    motionSurface = "0ms";
    await act(() => dispatch("click", document.getElementById("row-interface")));
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("open");
    await act(() => dispatch("click", backBtn));
    expect(subpageLayer.getAttribute("data-subpage-state")).toBe("closed");
    expect(subpageLayer.hasAttribute("hidden")).toBe(true);
  } finally {
    await act(() => root.unmount());
  }
});
