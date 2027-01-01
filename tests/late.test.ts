import { act, createElement, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { late, lateModule, loadLateSurfaces } from "../src/client/ui/late";
import { mountReactDOM } from "./fixtures/react-dom";

const Ready = ({ name }: { name: string }) => createElement("p", null, `ready ${name}`);
const Waiting = ({ failed }: { failed: boolean }) => createElement("i", null, failed ? "failed" : "waiting");

describe("a surface that arrives late", () => {
  let page: ReturnType<typeof mountReactDOM>;
  const open = (Surface: ComponentType<{ name: string }>) => act(async () => { page.root.render(createElement(Surface, { name: "a" })); });
  const close = () => act(async () => { page.root.render(null); });
  const shown = () => page.container.textContent;
  beforeEach(() => { vi.useFakeTimers(); page = mountReactDOM(); });
  afterEach(async () => { await act(async () => page.root.unmount()); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("mounts a dismissible owner immediately and gives way to the surface", async () => {
    let arrive!: (surface: typeof Ready) => void;
    await open(late(() => new Promise<typeof Ready>(resolve => { arrive = resolve; }), Waiting));
    expect(shown()).toBe("waiting");
    await act(async () => { arrive(Ready); });
    expect(shown()).toBe("ready a");
  });

  it("says that it failed, and asks again the next time it opens", async () => {
    const load = vi.fn<() => Promise<typeof Ready>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(Ready);
    const Surface = late(load, Waiting);
    await open(Surface);
    expect(shown()).toBe("failed");
    await close();
    await open(Surface);
    expect(shown()).toBe("ready a");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("opens at once after the quiet loading, which passes over a file that fails", async () => {
    const lost = vi.fn(() => Promise.reject(new Error("offline"))), load = vi.fn(async () => Ready);
    const Lost = late(lost, Waiting);
    const Surface = late(load, Waiting);
    await loadLateSurfaces([Lost, Surface]);
    expect(lost).toHaveBeenCalledOnce();
    act(() => { page.root.render(createElement(Surface, { name: "a" })); });
    expect(shown()).toBe("ready a");
    expect(load).toHaveBeenCalledOnce();
  });

  it("does not load an unrelated control or start another download after leaving", async () => {
    const page = new AbortController();
    const first = late(async () => { page.abort(); return Ready; }, Waiting);
    const next = vi.fn(async () => Ready);
    const never = vi.fn(async () => Ready);
    late(never, Waiting);
    await loadLateSurfaces([first, late(next, Waiting)], page.signal);
    expect(next).not.toHaveBeenCalled();
    expect(never).not.toHaveBeenCalled();
  });

  it("shares one import across callers and forgets an owner dismissed before it resolves", async () => {
    let resolve!: (component: typeof Ready) => void;
    const load = vi.fn(() => new Promise<typeof Ready>(finish => { resolve = finish; }));
    const Surface = late(load, Waiting);
    const first = Surface.preload();
    await open(Surface);
    expect(Surface.preload()).toBe(first);
    await close();
    await act(async () => { resolve(Ready); await first; });
    expect(shown()).toBe("");
    await open(Surface);
    expect(shown()).toBe("ready a");
    expect(load).toHaveBeenCalledOnce();
  });

  it("retries a failed import on the same surface without remounting the player", async () => {
    const load = vi.fn<() => Promise<typeof Ready>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(Ready);
    let retry!: () => void;
    const Surface = late(load, props => {
      retry = props.retry;
      return createElement(Waiting, props);
    });
    await open(Surface);
    expect(shown()).toBe("failed");
    await act(async () => { retry(); retry(); });
    expect(shown()).toBe("ready a");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares success and failure across the two views of one room module", async () => {
    const load = vi.fn(async () => ({ create: Ready, edit: Ready })).mockRejectedValueOnce(new Error("unavailable"));
    const tools = lateModule(load);
    const Create = tools.view(module => module.create, Waiting);
    const Edit = tools.view(module => module.edit, Waiting);
    await open(Create);
    expect(shown()).toBe("failed");
    expect(load).toHaveBeenCalledOnce();
    await close();
    await open(Edit);
    expect(shown()).toBe("ready a");
    await open(Create);
    expect(shown()).toBe("ready a");
    expect(load).toHaveBeenCalledTimes(2);
  });
});
