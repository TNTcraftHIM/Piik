import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Btn } from "../src/client/components/living/primitives";
import type { GlyphName } from "../src/client/ui/icons";
import { mountReactDOM } from "./fixtures/react-dom";

afterEach(() => { vi.unstubAllGlobals(); });

it("draws a control's icon only when another icon replaces it", async () => {
  const { container, root } = mountReactDOM();
  const drawn: boolean[] = [];
  const show = async (icon: GlyphName, busy = false) => {
    await act(() => root.render(createElement(Btn, { icon, busy, title: { text: "Microphone" } })));
    drawn.push(/\blr-glyph-draw\b/.test(container.getElementsByTagName("svg")[0]!.getAttribute("class") ?? ""));
  };
  try {
    await show("microphone");
    await show("microphone", true);
    await show("microphone");
    await show("microphoneOff");
    // A button that has switched before still returns from busy to the same icon without drawing it.
    await show("microphoneOff", true);
    await show("microphoneOff");
    await show("microphone", true);
    await show("microphone");
    await act(() => root.render(null));
    await show("microphone", true);
    await show("microphone");
    expect(drawn).toEqual([false, false, false, true, false, false, false, true, false, false]);
  } finally {
    await act(() => root.unmount());
  }
});
