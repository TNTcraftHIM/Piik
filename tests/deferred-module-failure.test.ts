import { act, Component, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelSettingsError } from "../src/client/channel/components/ChannelSettingsDialog";
import { AppReleaseNotice } from "../src/client/components/living/AppReleaseNotice";
import { actionFailureCode } from "../src/client/lib/action-failure";
import { installDeferredModuleFailureTracking, isDeferredModuleFailure } from "../src/client/lib/deferred-module-failure";
import { say, setCopy } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

const { chunkFailure } = vi.hoisted(() => ({
  chunkFailure: new TypeError("Failed to fetch dynamically imported module"),
}));
vi.mock("../src/client/lib/release-notes", () => { throw chunkFailure; });

test("deferred module failures show a user-triggered refresh in the shared result", () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  try {
    installDeferredModuleFailureTracking();
  } finally {
    vi.unstubAllGlobals();
  }
  const error = new TypeError("The operation failed");
  const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: error });
  expect(target.dispatchEvent(event)).toBe(true);
  expect(isDeferredModuleFailure(error)).toBe(true);
  expect(isDeferredModuleFailure(new TypeError(error.message))).toBe(false);

  const html = renderToStaticMarkup(createElement(ChannelSettingsError, { error: "deferred_module_load_failed" }));
  expect(html).toContain(say("channel.error.deferredModuleLoad"));
  expect(html).toContain(`aria-label="${say("common.refresh")}"`);
  const ordinaryResult = renderToStaticMarkup(createElement(ChannelSettingsError, { error: "operation_failed" }));
  expect(ordinaryResult).toContain(say("channel.error.actionFailed"));
  expect(ordinaryResult).not.toContain("<button");
});

test("an action owner keeps the failure code the banner would show and ignores cancellation", () => {
  expect(actionFailureCode(new DOMException("Cancelled", "AbortError"))).toBeNull();
  expect(actionFailureCode(new DOMException("Declined", "NotAllowedError"))).toBe("NotAllowedError");
  expect(actionFailureCode(new Error("room_host_offline"))).toBe("room_host_offline");
  expect(actionFailureCode("unknown")).toBe("operation_failed");
});

test("release notes chunk failure stays inside the dialog and keeps the release page link", async () => {
  setCopy({ lang: "en" });
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  installDeferredModuleFailureTracking();
  target.dispatchEvent(Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: chunkFailure }));
  const { root, container, dispatch } = mountReactDOM();
  const body = document.createElement("body");
  container.appendChild(body);
  Object.assign(document, { body });
  const boundaryCaught = vi.fn();
  class OuterBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    componentDidCatch(error: Error) { boundaryCaught(error); }
    render() { return this.state.failed ? createElement("p", null, "page-crashed") : this.props.children; }
  }
  const releaseURL = "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.1.0";
  try {
    await act(() => root.render(createElement(OuterBoundary, null, createElement(AppReleaseNotice, {
      update: { kind: "update-available", version: "v3.1.0", revision: "b".repeat(40),
        url: releaseURL, releaseURL, body: "## Highlights\n\n- Improved sharing" },
    }))));
    const notesButton = Array.from(container.getElementsByTagName("button"))
      .find(button => button.textContent?.includes(say("client.update.notes")))!;
    await act(async () => { dispatch("click", notesButton); });
    expect(boundaryCaught).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("page-crashed");
    expect(body.textContent).toContain(say("channel.error.deferredModuleLoad"));
    expect(Array.from(body.getElementsByTagName("button")).some(button => button.getAttribute("aria-label") === say("common.refresh"))).toBe(true);
    expect(Array.from(body.getElementsByTagName("a")).some(link => link.getAttribute("href") === releaseURL)).toBe(true);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("an empty failure still gives its owner a message", () => {
  expect(actionFailureCode(new Error())).toBe("operation_failed");
});
