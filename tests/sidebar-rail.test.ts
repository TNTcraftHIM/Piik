import { act, createElement, useLayoutEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useSidebarRail } from "../src/client/components/living/use-sidebar-rail";
import { mountReactDOM } from "./fixtures/react-dom";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("keeps a sidebar's full form until its own edge has come to rest, and gives it back at once", async () => {
  const dom = mountReactDOM();
  let arrive = () => {};
  const closing = new Promise<void>(resolve => { arrive = resolve; }), other = new Promise<void>(() => {});
  let running: { transitionProperty: string; finished: Promise<unknown> }[] = [];
  const workspace = { getAnimations: () => running };
  const sidebar = { current: { closest: () => workspace } as unknown as HTMLElement };
  const seen: (string | undefined)[] = [];
  function Sidebar({ rail }: { rail: boolean }) {
    const state = useSidebarRail(rail, sidebar);
    useLayoutEffect(() => { seen.push(state); }, [state]);
    return null;
  }
  const render = (rail: boolean) => act(async () => dom.root.render(createElement(Sidebar, { rail })));

  await render(false);
  // The pane on the other side keeps moving; only the sidebar's own edges are waited for.
  running = [{ transitionProperty: "--workspace-sidebar-edge", finished: closing },
    { transitionProperty: "--site-bar-companion-edge", finished: other }];
  await render(true);
  expect(seen.at(-1)).toBe("folding");
  await act(async () => arrive());
  expect(seen.at(-1)).toBe("folded");

  await render(false);
  expect(seen.at(-1)).toBeUndefined();
  // Without motion there is nothing to wait for.
  running = [];
  await render(true);
  expect(seen.at(-1)).toBe("folded");

  // Reduced motion skips the intermediate layout, including when motion returns while folded.
  await render(false);
  document.documentElement.setAttribute("data-reduced-motion", "");
  seen.length = 0;
  await render(true);
  document.documentElement.removeAttribute("data-reduced-motion");
  await render(true);
  expect(seen).toEqual(["folded"]);

  await render(false);
  running = [{ transitionProperty: "--site-bar-edge", finished: other }];
  await render(true);
  expect(seen.at(-1)).toBe("folding");
  await render(false);
  expect(seen.at(-1)).toBeUndefined();
  await act(async () => dom.root.unmount());
});
