import { act, createElement, type ComponentProps } from "react";
import { expect, test, vi } from "vitest";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import type { ChannelRoomTool } from "../src/client/channel/components/ChannelRoomTool";

let width = 1360, selected = "friday";
let tool: ComponentProps<typeof ChannelRoomTool>;
vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/components/living/Header", async original => ({
  ...await original<typeof import("../src/client/components/living/Header")>(), HeaderControls: () => null,
}));
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({
  ChannelRoomTool(props: typeof tool) { tool = props; return null; },
}));
vi.mock("../src/client/pages/room-workspace/MovingContent", () => ({ MovingContent: () => null }));
vi.mock("../src/client/lib/use-element-size", async original => ({
  ...await original<typeof import("../src/client/lib/use-element-size")>(),
  useElementLayout: (_initial: unknown, layout: (w: number, h: number) => unknown) => [measure, layout(width, 844)],
}));
function measure() {}
vi.mock("../src/client/pages/ChannelPage", async original => {
  const real = await original<typeof import("../src/client/pages/ChannelPage")>();
  return { ...real, ChannelRoomPage: (props: ComponentProps<typeof real.ChannelRoomPage>) =>
    createElement(real.ChannelRoomPage, { ...props, selected }) };
});

test("a narrow window keeps a single control for a pinned tool in a restricted room until closed", async () => {
  vi.stubGlobal("location", new URL("https://room.test/?screens=0&layout=full&room-people=unadmitted"));
  const page = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { document: page });
  const { mountReactDOM } = await import("./fixtures/react-dom");
  const { root, container } = mountReactDOM();
  Object.assign(document, { hasFocus: () => false, body: container });
  vi.stubGlobal("history", { state: null });
  const render = () => act(() => root.render(createElement(ChannelRoomPreview)));
  const homes = () => Array.from(container.getElementsByTagName("div"))
    .filter(node => node.getAttribute("class") === "c3-standing-room-tools");
  const check = (parent: string) => {
    expect(homes()).toHaveLength(1);
    expect(tool.triggerHome === (homes()[0] as unknown)).toBe(true);
    expect((tool.triggerHome?.parentNode as HTMLElement).getAttribute("class")).toBe(parent);
  };
  const popup = Object.assign(new EventTarget(), { hasFocus: () => false }) as Document;
  try {
    await render();
    check("c3-room-name");
    await act(() => tool.onSurfaceChange({ open: true, mode: "panel-pinned", document: popup }));
    width = 560;
    await render();
    check("c3-dock-end");
    selected = "studio";
    await render();
    expect(tool.surface.mode).toBe("panel-pinned");
    check("c3-room-name");
    await act(() => tool.onSurfaceChange({ open: true, mode: "panel", document: popup }));
    check("c3-room-name");
    await act(() => tool.onSurfaceChange({ open: false, document: null }));
    expect(homes()).toHaveLength(0);
    expect(tool.triggerHome).toBeNull();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
