import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { TitledCard } from "../src/client/components/living/TitledCard";
import { mountReactDOM } from "./fixtures/react-dom";

it("a card stays while the focus is in a popover its button opened, and closes when the focus goes elsewhere", async () => {
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  const { container, root, dispatch } = mountReactDOM();
  try {
    await act(() => root.render(createElement(TitledCard, { id: "settings", title: "Settings" },
      createElement("button", { type: "button", popoverTarget: "picker" }))));
    const card = container.getElementsByTagName("div")[0]!, hidePopover = vi.fn();
    const [close, opener] = Array.from(card.getElementsByTagName("button"));
    Object.assign(card, {
      hidePopover, contains: (node: unknown) => node === close || node === opener,
      querySelector: (selector: string) => selector === '[popovertarget="picker"]' ? opener : null,
    });
    const focusGoesTo = (relatedTarget: unknown) => act(() => dispatch("focusout", opener, undefined, { relatedTarget }));
    const within = (id?: string) => ({ closest: () => id === undefined ? null : { id } });

    for (const kept of [within("picker"), close, null]) focusGoesTo(kept);
    expect(hidePopover).not.toHaveBeenCalled();
    for (const left of [within("another"), within()]) focusGoesTo(left);
    expect(hidePopover).toHaveBeenCalledTimes(2);
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("a sheet leaves an outside press to auto dismissal without moving the button before release", async () => {
  const { container, root, dispatch } = mountReactDOM();
  try {
    let pressed = false;
    const release = () => { pressed = false; };
    await act(() => root.render(createElement("section", null,
      createElement(TitledCard, { id: "settings", title: "Settings", placement: { sheet: true } }),
      createElement("button", { onPointerDown: () => { pressed = true; }, onPointerUp: release, onPointerCancel: release }))));
    const card = container.getElementsByTagName("div")[0]!, hidePopover = vi.fn();
    const button = container.getElementsByTagName("button").item(1)!;
    Object.assign(card, { hidePopover });
    Object.assign(button, { matches: (selector: string) => selector === ":active" && pressed });
    const blur = (relatedTarget: unknown) => act(() => dispatch("focusout", card, undefined, { relatedTarget }));
    expect(card.getAttribute("popover")).toBe("auto");
    for (const end of ["pointercancel", "pointerup"] as const) {
      act(() => dispatch("pointerdown", button));
      blur(button);
      expect(hidePopover).not.toHaveBeenCalled();
      act(() => dispatch(end, button));
    }
    blur(null);
    expect(hidePopover).not.toHaveBeenCalled();
    blur(button);
    expect(hidePopover).toHaveBeenCalledOnce();
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
