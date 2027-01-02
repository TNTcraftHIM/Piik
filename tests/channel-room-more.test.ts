import { act, createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { HeaderControls } from "../src/client/components/living/Header";
import { say } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

const tunnel = vi.hoisted(() => ({ domain: undefined as string | undefined, links: [] as { url: URL; title: string }[] }));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));
vi.mock("../src/client/lib/tunnel-links", () => ({ tunnelLinks: () => tunnel }));
afterEach(() => { vi.unstubAllGlobals(); Object.assign(tunnel, { domain: undefined, links: [] }); });

const menuOf = (container: Element) =>
  Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "menu")!;
const rolesIn = (node: Element) =>
  Array.from(node.getElementsByTagName("*")).filter(child => child.getAttribute("role") === "menuitem");

test("More offers browser handoff only in a top-level App with the current-page capability", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const render = async () => {
    await act(() => root.render(createElement(HeaderControls, {})));
    return rolesIn(menuOf(container)).find(item => item.getAttribute("href") === "piik://open-browser");
  };
  try {
    Object.assign(window, { top: window });
    expect(await render()).toBeUndefined();
    Object.assign(window, { piikOpenInBrowser: true });
    const link = (await render())!;
    expect(link?.textContent).toContain(say("startup.openInBrowser"));
    const click = vi.fn();
    Object.assign(link, { click });
    dispatch("keydown", link, " ");
    expect(click).toHaveBeenCalledOnce();
    Object.assign(window, { top: {} });
    expect(await render()).toBeUndefined();
  } finally { await act(() => root.unmount()); }
});

test("More moves focus through its commands and troubleshooting link in both directions", async () => {
  const { root, container, dispatch } = mountReactDOM();
  try {
    await act(() => root.render(createElement(HeaderControls, {})));
    const menu = menuOf(container);
    const items = rolesIn(menu);
    const last = items.at(-1)!;
    // Its description keeps the diagnostic report findable under the name of the task it serves.
    expect(last.textContent).toBe(say("report.title") + say("report.description"));
    expect(last.getAttribute("aria-describedby")).toBeTruthy();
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

test("More ends with the tunnel operator's pages, named by the tunnel they come from", async () => {
  Object.assign(tunnel, { domain: "piik.cc", links: [
    { url: new URL("https://piik.cc/notice"), title: "服务公告" },
    { url: new URL("https://piik.tv/"), title: "Piik" },
    { url: new URL("https://piik.cc/report"), title: "违规举报" },
  ] });
  const { root, container } = mountReactDOM();
  try {
    await act(() => root.render(createElement(HeaderControls, {})));
    const menu = menuOf(container);
    const [guide, report, separator, group] = Array.from(menu.childNodes) as Element[];
    expect([guide, report, separator, group].map(node => node.getAttribute("role"))).toEqual(["menuitem", "menuitem", "separator", "group"]);
    expect(report.textContent).toBe(say("report.title") + say("report.description"));
    // The group is named by its tunnel; the website the footer links already is not repeated in it.
    const label = Array.from(group.getElementsByTagName("span")).find(node => node.getAttribute("id") === group.getAttribute("aria-labelledby"));
    expect(label?.textContent).toBe(say("help.tunnelFrom", { domain: "piik.cc" }));
    expect(rolesIn(group).map(link => [link.getAttribute("href"), link.textContent])).toEqual([
      ["https://piik.cc/notice", "服务公告↗"], ["https://piik.cc/report", "违规举报↗"],
    ]);
    expect(guide.textContent).toBe(say("help.troubleshooting") + "↗");
  } finally { await act(() => root.unmount()); }
});
