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
      const dialog = node as unknown as HTMLDialogElement;
      Object.assign(node, { open: false, showModal() { dialog.open = true; }, close() { dialog.open = false; } });
    }
    return node;
  });
  return { root, container, page, dispatch };
}

test("cancelling a report opened from a dialog leaves the original dialog open", async () => {
  const { root, page, container, dispatch } = setupDialogDom(() => "0s");
  try {
    await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(ChannelSettingsDialog, { title: "Start", onClose: vi.fn(),
        children: createElement(ChannelSettingsDialog, { title: "Report", onClose: vi.fn(), children: "Report body" }) }))));
    const dialogs = Array.from(container.getElementsByTagName("dialog")) as unknown as HTMLDialogElement[];
    const report = dialogs.find(dialog => dialog.textContent?.includes("Report body"))!;
    const parent = dialogs.find(dialog => dialog !== report)!;
    expect(parent.open && report.open).toBe(true);
    await act(() => dispatch("cancel", report));
    expect(report.open).toBe(false);
    expect(parent.open).toBe(true);
    await act(() => dispatch("cancel", parent));
    expect(parent.open).toBe(false);
  } finally { await act(() => root.unmount()); }
});

function PagedDrawerHarness() {
  const [section, setSection] = useState<string | null>(null);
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
