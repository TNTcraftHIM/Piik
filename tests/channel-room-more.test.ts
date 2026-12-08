import { act, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelRoomMore } from "../src/client/channel/components/ChannelRoomMore";
import type { ChannelController } from "../src/client/channel/types";
import { say } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));
afterEach(() => vi.unstubAllGlobals());

test("More moves focus through its commands and troubleshooting link in both directions", async () => {
  const { root, container, dispatch } = mountReactDOM();
  try {
    await act(() => root.render(createElement(ChannelRoomMore, {
      channel: { pending: new Set<string>() } as unknown as ChannelController, onPersonalSettings: vi.fn(),
    })));
    const menu = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "menu")!;
    const items = Array.from(menu.getElementsByTagName("*")).filter(node => node.getAttribute("role") === "menuitem");
    expect(items.map(item => item.tagName)).toEqual(["button", "a", "button"]);
    expect(items[2].textContent).toContain(say("debug.exportAction"));
    // Supply focus and role queries for the XML DOM used by the React fixture.
    const page = menu.ownerDocument;
    for (const item of items) Object.assign(item, { focus: () => Object.assign(page, { activeElement: item }) });
    Object.assign(menu, { querySelectorAll: (selector: string) => items.filter(item => selector.includes(`[role="${item.getAttribute("role")}"]`)) });
    Object.assign(page, { activeElement: items[0] });
    dispatch("keydown", items[0], "ArrowDown");
    expect(Reflect.get(page, "activeElement")).toBe(items[1]);
    dispatch("keydown", items[1], "ArrowDown");
    expect(Reflect.get(page, "activeElement")).toBe(items[2]);
    dispatch("keydown", items[2], "ArrowDown");
    expect(Reflect.get(page, "activeElement")).toBe(items[0]);
    dispatch("keydown", items[0], "ArrowUp");
    expect(Reflect.get(page, "activeElement")).toBe(items[2]);
  } finally { await act(() => root.unmount()); }
});
