import { act, createElement, createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ChannelRoomTool } from "../src/client/channel/components/ChannelRoomTool";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/FloatingPanel", () => ({
  FloatingPanel: ({ children }: { children?: React.ReactNode }) => createElement("div", { className: "mock-floating-panel" }, children),
}));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderTool({ allowInlineTrigger, open = false, pip = false }: {
  allowInlineTrigger?: boolean;
  open?: boolean;
  pip?: boolean;
}) {
  setCopy({ lang: "en" });
  const { container, root } = mountReactDOM();
  Object.assign(window, {
    top: window,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    ...(pip ? { documentPictureInPicture: { requestWindow: vi.fn() } } : {}),
  });
  const append = (parent: HTMLElement, ...nodes: Node[]) => {
    for (const node of nodes) parent.appendChild(node);
  };
  const previous = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation((name: string) => {
    const node = previous(name) as HTMLElement;
    Object.assign(node, {
      append: (...nodes: Node[]) => append(node, ...nodes),
      remove: () => node.parentNode?.removeChild(node),
    });
    return node;
  });
  const triggerHome = document.createElement("div");
  const couch = createRef<HTMLDivElement>();
  const conversation = createRef<HTMLDivElement>();
  const voice = createRef<HTMLDivElement>();

  act(() => {
    root.render(createElement("div", null,
      createElement("div", { ref: couch, className: "home-couch" }),
      createElement("div", { ref: conversation, className: "home-chat" }),
      createElement("div", { ref: voice, className: "home-voice" }),
      createElement(ChannelRoomTool, {
        sessionId: "session-1",
        title: "Lounge",
        home: { couch, conversation, voice },
        triggerHome,
        allowInlineTrigger,
        surface: { open, document: open ? document : null },
        onSurfaceChange: vi.fn(),
        couch: createElement("span", null, "couch-content"),
        conversation: createElement("span", null, "chat-content"),
        voice: createElement("span", null, "voice-content"),
      }),
    ));
  });
  return { container, root, triggerHome };
}

it("hides the room tool trigger on phone when Document PiP is unavailable while keeping slots intact", () => {
  const { container, root, triggerHome } = renderTool({ allowInlineTrigger: false, pip: false });
  expect(Array.from(triggerHome.getElementsByTagName("button"))).toHaveLength(0);
  expect(container.textContent).toContain("couch-content");
  expect(container.textContent).toContain("chat-content");
  expect(container.textContent).toContain("voice-content");
  act(() => { root.unmount(); });
});

it("keeps the room tool trigger when Document PiP is available even with inline trigger disabled", () => {
  const { root, triggerHome } = renderTool({ allowInlineTrigger: false, pip: true });
  const buttons = Array.from(triggerHome.getElementsByTagName("button"));
  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.getAttribute("aria-label")).toBe(t("en", "channel.roomTool.popOutRoom"));
  act(() => { root.unmount(); });
});

it("keeps the desktop inline room tool trigger without Document PiP", () => {
  const { root, triggerHome } = renderTool({ allowInlineTrigger: true, pip: false });
  const buttons = Array.from(triggerHome.getElementsByTagName("button"));
  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.getAttribute("aria-label")).toBe(t("en", "channel.roomTool.roomPanel"));
  act(() => { root.unmount(); });
});

it("keeps the return trigger visible if an inline room tool is already open", () => {
  const { root, triggerHome } = renderTool({ allowInlineTrigger: false, open: true, pip: false });
  const buttons = Array.from(triggerHome.getElementsByTagName("button"));
  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.getAttribute("aria-label")).toBe(t("en", "channel.roomTool.returnRoomToPage"));
  act(() => { root.unmount(); });
});
