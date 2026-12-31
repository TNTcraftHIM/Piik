import { act, createElement } from "react";
import { expect, test, vi } from "vitest";
import { LauncherWorkspace } from "../src/client/components/living/LauncherWorkspace";
import { PHONE_WIDTH } from "../src/client/lib/workspace-metrics";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

test("the launcher keeps the phone drawer through rotation and keyboard resize without folding a short desktop", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const observers = new Set<() => void>();
  class Observer {
    private measure: () => void;
    constructor(measure: () => void) { this.measure = measure; }
    observe() { observers.add(this.measure); }
    disconnect() { observers.delete(this.measure); }
  }
  const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetLeft: 0, offsetTop: 0 });
  const screen = { width: 390, height: 844 };
  Object.assign(document, { body: container, defaultView: window });
  Object.assign(window, {
    innerWidth: 390, innerHeight: 844, screen, visualViewport: viewport, ResizeObserver: Observer,
    setTimeout, clearTimeout, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    matchMedia: (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("ResizeObserver", Observer);
  const resize = async (width: number, height: number) => {
    Object.assign(window, { innerWidth: width, innerHeight: height });
    Object.assign(container.firstChild!, { offsetWidth: width, offsetHeight: height });
    await act(() => { for (const measure of [...observers]) measure(); });
  };
  const button = (key: "client.sites.openList" | "client.sites.closeList" | "client.sites.collapseList") => {
    const node = Array.from(container.getElementsByTagName("button")).find(b => b.getAttribute("aria-label") === t("en", key));
    expect(node, key).toBeDefined();
    return node!;
  };
  try {
    const workspace = createElement(LauncherWorkspace, {
      header: { appVersion: "3.3", appControl: null, diagnostics: false },
      directory: () => null, onAddBookmark() {}, onSettings() {}, stage: "off",
      invitationForm: createElement("input"), startAction: createElement("button", null, "Start"), siteActions: null,
    });
    await act(() => root.render(workspace));
    await act(() => dispatch("click", button("client.sites.openList")));
    Object.assign(screen, { width: 844, height: 390 });
    await resize(844, 390);
    await act(() => dispatch("click", button("client.sites.closeList")));
    const input = container.getElementsByTagName("input")[0]! as unknown as HTMLInputElement;
    input.value = "draft";
    await act(() => {
      Object.assign(viewport, { width: 844, height: 180 });
      viewport.dispatchEvent(new Event("resize"));
    });
    button("client.sites.openList");
    await act(() => {
      Object.assign(viewport, { height: 390 });
      viewport.dispatchEvent(new Event("resize"));
    });
    expect(container.getElementsByTagName("input")[0]).toBe(input);
    expect(input.value).toBe("draft");
    Object.assign(screen, { width: 390, height: 844 });
    await resize(390, 844);
    button("client.sites.openList");
    Object.assign(screen, { width: 1366, height: 768 });
    Object.assign(viewport, { width: 1366, height: 390 });
    await resize(1366, 390);
    button("client.sites.collapseList");

    await resize(PHONE_WIDTH, 390);
    button("client.sites.openList");
    await resize(1366, 768);
    button("client.sites.collapseList");
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
