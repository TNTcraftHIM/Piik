import { act, createElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { AppConnectionButton } from "../src/client/components/living/AppConnectionButton";
import { channelAppDiscovery } from "../src/client/channel/app-link";
import { takeClientLaunchBootstrap } from "../src/client/lib/app-launch";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));

test("the App window opens the site's approval page from its toolbar, then reconnects silently on return", async () => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const events = new EventTarget();
  const site = "https://room.example";
  const approval = "http://127.0.0.1:39721/app?site=" + encodeURIComponent(site);
  const popup = { closed: false, close: vi.fn() };
  const open = vi.fn(() => popup);
  Object.assign(window, { piikNativeWindow: "integrated", top: window, open, setTimeout, clearTimeout,
    location: new URL(site + "/?piik-app-port=39721#piik-app=1"), history: { replaceState: vi.fn() },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events) });
  takeClientLaunchBootstrap();
  vi.stubGlobal("navigator", { permissions: { query: async () => Object.assign(new EventTarget(), { state: "prompt" }) } });
  let approved = false;
  const identity = { service: "piik-app", ...PRODUCT_VERSION, port: 39721 };
  const launcher = new URL(approval).origin;
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.origin !== launcher) throw new Error("Unexpected App port");
    if (url.pathname === "/connect-discovery") return Response.json({ ...identity, connectURL: launcher + "/app" });
    if (url.pathname !== "/health") throw new Error("Unexpected App request");
    return approved ? Response.json({ ...identity, token: "fixture" }) : new Response(null, { status: 403 });
  });
  vi.stubGlobal("fetch", fetcher);
  const onConnected = vi.fn();
  const render = (key: string) => act(async () => {
    dom.root.render(createElement(AppConnectionButton, { key, discovery: channelAppDiscovery, onConnected }));
  });
  const button = () => dom.container.getElementsByTagName("button")[0]!;
  try {
    await render("first-entry");
    expect(Array.from(button().getElementsByTagName("span")).find(el => el.getAttribute("class") === "lr-cap")?.textContent)
      .toBe(t("en", "client.connect.action"));
    expect(button().getAttribute("aria-label")).toBe(t("en", "client.connect.action"));
    expect(button().getAttribute("aria-description")).toBe(t("en", "client.connect.approvalHint"));
    expect(open).not.toHaveBeenCalled();
    await act(async () => dom.dispatch("click", button()));
    expect(open).toHaveBeenCalledExactlyOnceWith(approval, "_blank");
    expect(onConnected).not.toHaveBeenCalled();
    approved = true;
    await act(async () => { events.dispatchEvent(Object.assign(new Event("message"), { source: popup,
      origin: new URL(approval).origin, data: { type: "piik-app-approved", site } })); });
    expect(onConnected).toHaveBeenCalledOnce();
    await render("return");
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.every(([url]) => new URL(url).origin === launcher)).toBe(true);
  } finally {
    await act(() => dom.root.unmount());
    window.location.hash = "piik-app=1";
    window.location.search = "";
    takeClientLaunchBootstrap();
    vi.unstubAllGlobals();
  }
});
