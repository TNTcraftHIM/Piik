import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { RoomHeading } from "../src/client/pages/room-workspace/RoomHeading";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("../src/client/channel/components/ChannelRoomInvitation", () => ({ ChannelRoomInvitation: () => null }));
vi.mock("../src/client/channel/protocol", () => ({ can: () => false }));
vi.mock("../src/client/ui/copy", () => ({ useCopy: () => ({ lang: "en" }) }));

it("keeps six em of a phone room title, folding App before Invite and restoring both", async () => {
  const { root } = mountReactDOM();
  let width = 390, em = 16, maxWidth = "none";
  const dataset: DOMStringMap = {};
  const frames = new Map<number, () => void>();
  let sequence = 0, resize!: () => void;
  const disconnect = vi.fn();
  Object.assign(window, {
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    },
    requestAnimationFrame: (callback: () => void) => { frames.set(++sequence, callback); return sequence; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    getComputedStyle: () => ({ paddingLeft: "2px", paddingRight: "2px", borderLeftWidth: "1px",
      borderRightWidth: "1px", fontSize: em + "px", maxWidth }),
  });
  Object.assign(document, {
    defaultView: window,
    createRange: () => {
      let title: HTMLElement;
      return { selectNodeContents(node: HTMLElement) { title = node; },
        getBoundingClientRect: () => ({ width: title.textContent!.length * em }) };
    },
  });
  // At 390px the other controls leave 80px for text. Each label can return 24px.
  const measure = (bar: HTMLElement | null) => {
    if (!bar) return;
    const heading = bar.firstElementChild ?? bar.firstChild as HTMLElement;
    const title = heading.getElementsByTagName("h2")[0]!;
    Object.assign(title, { checkVisibility: () => true, getBoundingClientRect: () => ({
      width: width - 310 + 6 + ("appIcon" in dataset ? 24 : 0) + ("inviteIcon" in dataset ? 24 : 0),
    }) });
    Object.assign(heading, { parentElement: bar, querySelector: () => title });
    Object.assign(bar, { dataset, querySelector: (selector: string) => selector === ".c3-global-tools" ? bar : null });
  };
  const show = (name: string) => act(() => root.render(createElement("header", { ref: measure },
    createElement(RoomHeading, { channel: {}, room: { id: "room", name }, form: { phone: true }, list: {} } as ComponentProps<typeof RoomHeading>))));
  const flush = () => {
    resize();
    expect(frames.size).toBe(1);
    const [callback] = frames.values();
    frames.clear();
    callback!();
  };
  try {
    await show("Short");
    expect(dataset).toEqual({});
    await show("Long room name");
    expect(dataset.appIcon).toBe("");
    expect(dataset.inviteIcon).toBeUndefined();
    width = 406; // Exactly six em fit with both labels.
    flush();
    expect(dataset).toEqual({});
    width = 405.75;
    flush();
    expect(dataset.appIcon).toBe("");
    width = 390;
    em = 18;
    flush();
    expect(dataset.appIcon).toBe("");
    expect(dataset.inviteIcon).toBe("");
    width = 430;
    resize();
    flush();
    expect(dataset).toEqual({});
    width = 390;
    maxWidth = "80px";
    flush();
    expect(dataset).toEqual({});
    maxWidth = "none";
    em = 13;
    flush();
    expect(dataset).toEqual({});
    em = 16;
    flush();
    expect(dataset.appIcon).toBe("");
    resize();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(disconnect).toHaveBeenCalled();
  expect(frames.size).toBe(0);
  expect(dataset).toEqual({});
});
