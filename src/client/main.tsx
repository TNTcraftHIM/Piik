import type { ComponentType } from "react";
import { mountApp } from "./mount";
import { PageNotFound, type StartupRequirement } from "./components/living/StartupFailure";
import { linkedDiagnosticParameter } from "./lib/linked-diagnostic";
import { hasAndroidPickerHandoff } from "./native/activation";
import "./channel/bootstrap";

async function loadPage(): Promise<ComponentType | StartupRequirement> {
  const notFound = document.querySelector('meta[name="piik-page"][content="not-found"]');
  const launcher = location.pathname === "/app" || location.pathname === "/app/";
  if (!notFound && (typeof HTMLElement.prototype.showPopover !== "function"
    || typeof HTMLElement.prototype.hidePopover !== "function")) {
    return launcher && location.protocol === "http:" && location.hostname === "127.0.0.1" && hasAndroidPickerHandoff()
      ? "updateAndroidWebView" : "updateBrowser";
  }
  if (window.piikNativeWindow) await import("./ui/native-window");
  if (notFound) return PageNotFound;

  if (import.meta.env.DEV) {
    switch (location.pathname) {
      case "/__tooltip-preview": return (await import("./pages/TooltipPreviewPage")).TooltipPreviewPage;
      case "/__status-preview": return (await import("./pages/StatusPreviewPage")).StatusPreviewPage;
    }
  }
  if (launcher) {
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
