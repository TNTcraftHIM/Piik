import { act, createElement, type ReactElement } from "react";
import { expect, it, vi } from "vitest";
import { AudioVolumeMenu } from "../src/client/components/living/AudioVolumeMenu";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { mountReactDOM } from "./fixtures/react-dom";

it("opens the slider for keyboard focus that a closing popover returns, once that popover has closed", async () => {
  vi.useFakeTimers();
  const { container, root } = mountReactDOM();
  const page = container.ownerDocument!;
  const view = Object.assign(new EventTarget(), {
    document: page, innerWidth: 640, innerHeight: 480, HTMLIFrameElement: class {}, cancelAnimationFrame() {},
    setTimeout: (run: () => void, delay?: number) => globalThis.setTimeout(run, delay),
    clearTimeout: (id: number) => globalThis.clearTimeout(id),
  });
  Object.assign(page, { defaultView: view });
  vi.stubGlobal("window", view);
  // No popover may be shown while another is shown or hidden, as when Escape hides one and focus returns from it.
  let hiding = false, open = false;
  const showPopover = vi.fn(() => {
    if (hiding) throw new DOMException("Invalid to show a popover during another show operation", "InvalidStateError");
    open = true;
  });
  const create = vi.mocked(page.createElement).getMockImplementation()!;
  vi.mocked(page.createElement).mockImplementation(tag => {
    const node = create(tag);
    if (tag === "div") Object.assign(node, {
      showPopover, hidePopover: () => { open = false; }, matches: (selector: string) => selector === ":popover-open" && open,
    });
    return node;
  });
  let menu!: ReactElement<{ onFocusCapture(event: object): void }>;
  function Harness() {
    menu = AudioVolumeMenu({ volume: 1, onVolume() {}, label: "voice.listenPerson", children: createElement("button") });
    return menu;
  }
  try {
    await act(() => root.render(createElement(SurfaceDocument.Provider, { value: page as unknown as Document },
      createElement(Harness))));
    const anchor = container.getElementsByTagName("span")[0], button = container.getElementsByTagName("button")[0];
    Object.assign(anchor, { contains: (node: unknown) => node === button });
    Object.assign(button, { matches: (selector: string) => selector === ":focus-visible" });
    hiding = true;
    act(() => menu.props.onFocusCapture({ target: button, currentTarget: anchor, relatedTarget: null }));
    hiding = false;
    await act(() => vi.runOnlyPendingTimers());
    expect(showPopover).toHaveBeenCalledOnce();
    expect(open).toBe(true);
  } finally {
    await act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
