import { act, createElement, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import { say, setCopy } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/components/living/Header", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/components/living/Header")>(), HeaderControls: () => null,
}));
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({ ChannelRoomTool: () => null }));
vi.mock("../src/client/channel/components/ChannelCouch", () => ({ ChannelCouch: () => null }));
vi.mock("../src/client/pages/room-workspace/MovingContent", () => ({ MovingContent: () => null }));
vi.mock("../src/client/pages/ChannelPage", async importOriginal => {
  const page = await importOriginal<typeof import("../src/client/pages/ChannelPage")>();
  return { ...page, ChannelRoomPage(props: Parameters<typeof page.ChannelRoomPage>[0]) {
    const [selected, onSelect] = useState("");
    return createElement(page.ChannelRoomPage, { ...props, selected, onSelect });
  } };
});
vi.mock("../src/client/pages/room-workspace/RoomShareDock", () => ({
  RoomShareDock: ({ roomId, pickerRequested }: { roomId: string; pickerRequested: boolean }) =>
    pickerRequested ? createElement("output", { id: "picker-room" }, roomId) : null,
}));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test.each([
  ["studio", "", "studio"],
  ["friday", "", "friday"],
  ["deleted", "", "new"],
  ["friday", "&host-offline&offline-locked", "new"],
  ["friday", "&host-offline", "unavailable"],
  ["studio", "&room-people=unadmitted", "new"],
  ["deleted", "&guest&creation-policy=owner_only", "unavailable"],
  ["friday", "&guest&creation-policy=owner_only", "friday"],
])("Minimal start sharing uses the eligible last room (%s%s)", async (last, extra, expected) => {
  setCopy({ lang: "en" });
  vi.stubGlobal("location", new URL(`https://room.test/?layout=minimal&screens=0${extra}`));
  vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(document, { hasFocus: () => false });
  const stored = JSON.stringify({ lastRoomByIdentity: { [JSON.stringify(["sample", "sample-ada"])]: last } });
  Object.assign(window, { localStorage: { getItem: (key: string) => key === "piik:room-preferences:v1" ? stored : null } });
  try {
    await act(() => root.render(createElement(ChannelRoomPreview)));
    const start = Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("aria-label") === say("host.start"));
    if (expected === "unavailable") {
      expect(start).toBeUndefined();
      return;
    }
    expect(start).toBeDefined();
    expect(document.getElementById("picker-room")).toBeNull();
    await act(() => dispatch("click", start));
    const room = document.getElementById("picker-room")?.textContent;
    if (expected === "new") expect(room).toMatch(/^sample-room-/);
    else expect(room).toBe(expected);
  } finally { await act(() => root.unmount()); }
});
