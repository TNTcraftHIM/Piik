import type { ComponentType } from "react";
import { mountApp } from "./mount";
import { PageNotFound, type StartupRequirement } from "./components/living/StartupFailure";
import "./channel/bootstrap";

async function loadPage(): Promise<ComponentType | StartupRequirement> {
  if (window.piikNativeWindow) {
    if (window.piikNativeWindow === "integrated" && window.ipc && typeof ResizeObserver !== "function") {
      return "ResizeObserver";
    }
    await import("./ui/native-window");
  }
  if (document.querySelector('meta[name="piik-page"][content="not-found"]')) {
    return PageNotFound;
  }
  if (typeof HTMLElement.prototype.showPopover !== "function"
    || typeof HTMLElement.prototype.hidePopover !== "function") return "Popover";

  if (import.meta.env.DEV) {
    switch (location.pathname) {
      case "/__tooltip-preview": return (await import("./pages/TooltipPreviewPage")).TooltipPreviewPage;
      case "/__status-preview": return (await import("./pages/StatusPreviewPage")).StatusPreviewPage;
    }
  }
  if (typeof AbortController !== "function") return "AbortController";
  if (typeof TextEncoder !== "function") return "TextEncoder";
  if (location.pathname === "/client" || location.pathname === "/client/") {
    return (await import("./pages/AppLauncherPage")).AppLauncherPage;
  }
  if (typeof WebSocket !== "function") return "WebSocket";
  if (typeof WebAssembly === "undefined") return "WebAssembly";
  if (typeof globalThis.crypto?.randomUUID !== "function") {
    return globalThis.isSecureContext ? "crypto.randomUUID" : "secure-address";
  }
  if (typeof TextDecoder !== "function") return "TextDecoder";
  return (await import("./pages/ChannelPage")).ChannelPage;
}

void mountApp(loadPage);
