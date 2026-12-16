import { act, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { HeaderControls, type HeaderPane } from "../src/client/components/living/Header";
import { say } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));
afterEach(() => vi.unstubAllGlobals());

test("More keeps the same selected and disabled panes as the room header", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const people = vi.fn(), connections = vi.fn();
  try {
    const panes: HeaderPane[] = [
      { icon: "users", label: say("channel.people.users"), controls: "c3-people", open: false, disabled: true, toggle: people },
      { icon: "gauge", label: say("host.details"), controls: "c3-connections-panel", open: true, toggle: connections },
    ];
    await act(() => root.render(createElement<{ panes: HeaderPane[] }>(HeaderControls, { panes })));
    const items = Array.from(container.getElementsByTagName("button")).filter(node => node.getAttribute("role") === "menuitemcheckbox");
    expect(items.map(item => [item.textContent, item.getAttribute("aria-controls"), item.getAttribute("aria-checked")])).toEqual([
      [say("channel.people.users"), "c3-people", "false"],
      [say("host.details"), "c3-connections-panel", "true"],
    ]);
    expect(items[0].hasAttribute("disabled")).toBe(true);
    await act(() => dispatch("click", items[1]));
    expect(connections).toHaveBeenCalledOnce();
    expect(people).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); }
});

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
