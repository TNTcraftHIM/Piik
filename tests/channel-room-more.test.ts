import { act, createElement, type ComponentType } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { HeaderControls } from "../src/client/components/living/Header";
import { say } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));
afterEach(() => vi.unstubAllGlobals());

test("More moves focus through its commands and troubleshooting link in both directions", async () => {
  const { root, container, dispatch } = mountReactDOM();
  try {
    await act(() => root.render(createElement(HeaderControls, {})));
    const menu = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "menu")!;
    const items = Array.from(menu.getElementsByTagName("*")).filter(node => node.getAttribute("role") === "menuitem");
    const last = items.at(-1)!;
    expect(last.textContent).toBe(say("debug.export"));
    // Supply focus and role queries for the XML DOM used by the React fixture.
    const page = menu.ownerDocument;
    for (const item of items) Object.assign(item, { focus: () => Object.assign(page, { activeElement: item }) });
    Object.assign(menu, { querySelectorAll: (selector: string) => items.filter(item => selector.includes(`[role="${item.getAttribute("role")}"]`)) });
    Object.assign(page, { activeElement: items[0] });
    dispatch("keydown", items[0], "ArrowDown");
    expect(Reflect.get(page, "activeElement")).toBe(items[1]);
    Object.assign(page, { activeElement: last });
    dispatch("keydown", last, "ArrowDown");
    expect(Reflect.get(page, "activeElement")).toBe(items[0]);
    dispatch("keydown", items[0], "ArrowUp");
    expect(Reflect.get(page, "activeElement")).toBe(last);
  } finally { await act(() => root.unmount()); }
});

test("More carries the open room's settings, which its row shows only under a pointer or keyboard focus", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const open = vi.fn();
  try {
    // The props parameter has a default, which hides its shape from createElement.
    const Controls = HeaderControls as ComponentType<NonNullable<Parameters<typeof HeaderControls>[0]>>;
    await act(() => root.render(createElement(Controls, { roomSettings: { label: say("room.settings.title"), open } })));
    const menu = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "menu")!;
    const first = Array.from(menu.getElementsByTagName("*")).find(node => node.getAttribute("role") === "menuitem")!;
    expect(first.textContent).toBe(say("room.settings.title"));
    expect(first.getAttribute("aria-haspopup")).toBe("dialog");
    await act(() => dispatch("click", first));
    expect(open).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});
