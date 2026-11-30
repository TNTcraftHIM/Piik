import { act, createElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { AppConnectionButton } from "../src/client/components/living/AppConnectionButton";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));

test("the App window opens the site's approval page from its toolbar, then reconnects silently on return", async () => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const events = new EventTarget();
  const site = "https://room.example";
  const approval = "http://127.0.0.1:39721/client?site=" + encodeURIComponent(site);
  const popup = { closed: false, close: vi.fn() };
  const open = vi.fn(() => popup);
  Object.assign(window, { piikNativeWindow: "integrated", location: new URL(site), open,
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events) });
  const health = { port: 39721, version: undefined };
  let permission = false, approved = false;
  const discovery = {
    connect: vi.fn(async (options?: { waitForPermission?: boolean }) => {
      if (options?.waitForPermission) permission = true;
      return permission ? approval : null;
    }),
    health: vi.fn(async () => approved ? health : null),
    compatibilityIssue: () => null,
  };
  const onConnected = vi.fn();
  const render = (key: string) => act(async () => {
    dom.root.render(createElement(AppConnectionButton, { key, discovery, onConnected }));
  });
  const button = () => dom.container.getElementsByTagName("button")[0]!;
  try {
    await render("first-entry");
    expect(button().textContent).toBe(t("en", "client.connect.thisSite"));
    await act(async () => dom.dispatch("click", button()));
    expect(button().textContent).toBe(t("en", "client.connect.reviewAccess"));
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
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});
