import type { ComponentType } from "react";
import { mountApp } from "./mount";
import { PageNotFound, type StartupRequirement } from "./components/living/StartupFailure";
import { linkedDiagnosticParameter } from "./lib/linked-diagnostic";
import "./channel/bootstrap";

async function loadPage(): Promise<ComponentType | StartupRequirement> {
  const notFound = document.querySelector('meta[name="piik-page"][content="not-found"]');
  if (!notFound && (typeof HTMLElement.prototype.showPopover !== "function"
    || typeof HTMLElement.prototype.hidePopover !== "function")) return "updateBrowser";
  if (window.piikNativeWindow) await import("./ui/native-window");
  if (notFound) return PageNotFound;

  if (import.meta.env.DEV) {
    switch (location.pathname) {
      case "/__tooltip-preview": return (await import("./pages/TooltipPreviewPage")).TooltipPreviewPage;
      case "/__status-preview": return (await import("./pages/StatusPreviewPage")).StatusPreviewPage;
    }
  }
  if (location.pathname === "/client" || location.pathname === "/client/") {
    if (new URLSearchParams(location.hash.slice(1)).has(linkedDiagnosticParameter)) {
      return (await import("./pages/AppDiagnosticPage")).AppDiagnosticPage;
    }
    return (await import("./pages/AppLauncherPage")).AppLauncherPage;
  }
  if (typeof WebAssembly === "undefined") return "allowWebAssembly";
  if (typeof globalThis.crypto?.randomUUID !== "function") {
    return globalThis.isSecureContext ? "updateBrowser" : "secureAddress";
  }
  return (await import("./pages/ChannelPage")).ChannelPage;
}

void mountApp(loadPage);
