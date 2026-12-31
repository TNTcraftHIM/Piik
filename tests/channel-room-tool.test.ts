import { act, createElement, useEffect, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ChannelRoomTool, type RoomToolSurface } from "../src/client/channel/components/ChannelRoomTool";
import type { OverlayMode } from "../src/client/channel/components/voice-overlay";
import { setCopy, t } from "../src/client/ui/copy";
vi.stubGlobal("document", { oninput: null, createElement: () => ({ style: {} }) });
vi.stubGlobal("window", { document });
const { mountReactDOM } = await import("./fixtures/react-dom");
vi.unstubAllGlobals();

let nativeDocument: Document | null = null;
let capturedPanel: { onDetachedTrigger?: () => void; className?: string } = {};
vi.mock("../src/client/components/living/FloatingPanel", () => ({
  FloatingPanel: ({ children, className, onNativeReady, onDetachedTrigger }: {
    onDetachedTrigger?: () => void;
    children?: React.ReactNode;
    className?: string;
    onNativeReady?: (owner: Document) => void;
  }) => {
    capturedPanel = { className, onDetachedTrigger };
    useEffect(() => { if (nativeDocument) onNativeReady?.(nativeDocument); }, [onNativeReady]);
    return createElement("div", { className: `mock-floating-panel ${className ?? ""}` }, children);
  },
}));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));

afterEach(() => {
  nativeDocument = null;
  capturedPanel = {};
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderTool({ allowInlineTrigger, open = false, pip = false, mode }: {
  allowInlineTrigger?: boolean;
  open?: boolean;
  pip?: boolean;
  mode?: OverlayMode;
}) {
  setCopy({ lang: "en" });
  const { container, root, dispatch } = mountReactDOM();
  Object.assign(window, {
    top: window, piikVoiceOverlay: !!nativeDocument,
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

  function Tool({ sessionId }: { sessionId: string }) {
    const [surface, onSurfaceChange] = useState<RoomToolSurface>({ open, document: open ? nativeDocument ?? document : null, mode });
    return createElement("div", null,
      createElement(ChannelRoomTool, {
        sessionId,
        title: "Lounge",
        triggerHome,
        allowInlineTrigger,
        voiceRoomName: mode && "Lounge",
        surface, onSurfaceChange,
        children: shown => createElement("span", null, shown ? "chat-shown" : "chat-kept"),
        voicePeople: createElement("span", null, "voice-people"),
        voiceControls: createElement("span", null, "voice-controls"),
      }),
    );
  }
  const render = (sessionId: string) => act(() => { root.render(createElement(Tool, { sessionId })); });
  render("session-1");
  return { container, root, triggerHome, dispatch, render };
}

it("hides the room tool trigger on phone when Document PiP is unavailable", () => {
  const { root, triggerHome } = renderTool({ allowInlineTrigger: false, pip: false });
  expect(Array.from(triggerHome.getElementsByTagName("button"))).toHaveLength(0);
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
  expect(buttons[0]?.getAttribute("aria-label")).toBe(t("en", "channel.roomTool.openPanel"));
  act(() => { root.unmount(); });
});

it.each([false, true])("names the action that closes the actual room surface (detached %s)", detached => {
  if (detached) nativeDocument = { defaultView: {} } as Document;
  const { root, triggerHome } = renderTool({ allowInlineTrigger: false, open: true, pip: true });
  const label = t("en", detached ? "channel.roomTool.closeWindow" : "channel.roomTool.closePanel");
  expect(triggerHome.getElementsByTagName("button")[0]?.getAttribute("aria-label")).toBe(label);
  act(() => { root.unmount(); });
});

it.each([
  { detached: true, mode: "panel", people: false, controls: true },
  { detached: true, mode: "editing", people: true, controls: true },
  { detached: true, mode: "pinned", people: true, controls: false },
  // The page shows its own voice controls beside a panel in it.
  { detached: false, mode: "editing", people: true, controls: false },
] as const)("a window apart from the page has the call's controls until it is pinned (detached $detached, $mode)", ({ detached, mode, people, controls }) => {
  if (detached) nativeDocument = { defaultView: {} } as Document;
  const { container, root } = renderTool({ open: true, pip: true, mode });
  expect(container.textContent?.includes("voice-people")).toBe(people);
  // Chat keeps its place while Voice shows.
  expect(container.textContent).toContain(people ? "chat-kept" : "chat-shown");
  expect(container.textContent?.includes("voice-controls")).toBe(controls);
  act(() => { root.unmount(); });
});

function renderOverlay(perPixel: boolean) {
  const bridge = Object.assign(vi.fn<(mode: string, opacity: number) => boolean>(() => true), { supportedModes: ["panel", "editing", "pinned", "panel-pinned"] as const });
  nativeDocument = { defaultView: {
    piikSetVoiceOverlay: bridge, piikVoiceOverlayTransparency: perPixel ? "per-pixel" : undefined,
  } } as unknown as Document;
  const tool = renderTool({ open: true, pip: true });
  const settings = () => Array.from(tool.container.getElementsByTagName("div"))
    .find(node => node.getAttribute("role") === "dialog" && node.getAttribute("aria-label") === t("en", "channel.roomTool.settings"));
  return { ...tool, bridge, settings };
}

it("shows labeled pin control and live per-pixel transparency preview only when the overlay bridge exists", () => {
  const { container, root, dispatch, settings } = renderOverlay(true);
  const buttons = Array.from(container.getElementsByTagName("button"));
  const pinTrigger = buttons.find(button => button.getAttribute("aria-label") === t("en", "channel.roomTool.settings"));
  expect(pinTrigger?.textContent).toBe(t("en", "channel.roomTool.pin"));
  expect(capturedPanel.className).not.toContain("is-see-through");

  const dialog = settings()!;
  const onToggle = vi.mocked(dialog.addEventListener).mock.calls.find(([name]) => name === "toggle")?.[1] as (event: object) => void;
  expect(onToggle).toBeTypeOf("function");

  act(() => { onToggle({ type: "toggle", target: dialog, currentTarget: dialog, newState: "open" }); });
  expect(capturedPanel.className).toContain("is-see-through");

  const transparent = () => Array.from(dialog.getElementsByTagName("button")).find(button => button.getAttribute("role") === "switch")!;
  expect(transparent().getAttribute("aria-checked")).toBe("true");
  act(() => { dispatch("click", transparent()); });
  expect(transparent().getAttribute("aria-checked")).toBe("false");
  expect(capturedPanel.className).not.toContain("is-see-through");
  act(() => { dispatch("click", transparent()); });

  act(() => { onToggle({ type: "toggle", target: dialog, currentTarget: dialog, newState: "closed" }); });
  expect(capturedPanel.className).not.toContain("is-see-through");
  act(() => { root.unmount(); });
});

it.each([true, false])("pins and unlocks from the main window (per-pixel %s)", perPixel => {
  const { settings, root, dispatch, triggerHome, bridge } = renderOverlay(perPixel);
  const label = () => triggerHome.getElementsByTagName("button")[0]?.getAttribute("aria-label");
  try {
    // The window can be pinned again after it is unlocked.
    for (let time = 0; time < 2; time++) {
      const dialog = settings()!;
      const pin = Array.from(dialog.getElementsByTagName("button"))
        .find(button => button.getAttribute("aria-label") === t("en", "channel.roomTool.pin"))!;
      act(() => { dispatch("click", pin); });
      expect(bridge).toHaveBeenCalledExactlyOnceWith("panel-pinned", perPixel ? 100 : 80);
      expect(label()).toBe(t("en", "channel.roomTool.unlock"));
      expect(capturedPanel.className).toContain("is-room-pinned");
      expect(capturedPanel.className?.includes("is-see-through")).toBe(perPixel);

      act(() => { capturedPanel.onDetachedTrigger!(); });
      expect(bridge).toHaveBeenCalledTimes(2);
      expect(bridge.mock.calls[1]![0]).toBe("panel");
      expect(label()).toBe(t("en", "channel.roomTool.closeWindow"));
      expect(capturedPanel.className).not.toContain("is-room-pinned");
      expect(capturedPanel.className).not.toContain("is-see-through");
      bridge.mockClear();
    }
  } finally { act(() => { root.unmount(); }); }
});

it("does not reuse the retired session's native readiness while the old surface is still reported", () => {
  const { root, settings, render, bridge } = renderOverlay(true);
  expect(settings()).toBeDefined();
  nativeDocument = null;
  render("session-2");
  expect(settings()).toBeUndefined();
  expect(bridge).not.toHaveBeenCalled();
  act(() => { root.unmount(); });
});

it("omits the pin when no overlay bridge is present", () => {
  const { container, root } = renderTool({ allowInlineTrigger: true, open: true, pip: true });
  const buttons = Array.from(container.getElementsByTagName("button"));
  expect(buttons.find(button => button.getAttribute("aria-label") === t("en", "channel.roomTool.settings"))).toBeUndefined();
  expect(container.getElementsByTagName("input")).toHaveLength(0);
  expect(capturedPanel.className).not.toContain("is-see-through");
  act(() => { root.unmount(); });
});
