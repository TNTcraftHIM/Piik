import type { ComponentType } from "react";
import { mountApp } from "./mount";
import { PageNotFound, type StartupRequirement } from "./components/living/StartupFailure";
import { linkedDiagnosticParameter } from "./lib/linked-diagnostic";
import { hasAndroidPickerHandoff } from "./native/activation";
import { loadRoomHosting } from "./channel/hosting";
import { refuseStrayFiles } from "./ui/file-drop";
import { trackPointerFocus } from "./ui/pointer-focus";
import { currentTheme, subscribeTheme } from "./ui/theme";
import "./channel/bootstrap";

// What surrounds the page takes the theme it shows, which a person can set apart from the system's: the browser's bars
// its wall, the Android App's window and system bars its theme.
function showThemeAround(): void {
  const wall = getComputedStyle(document.documentElement).getPropertyValue("--wall").trim();
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = wall;
  window.piikAndroidAppearance?.setTheme(currentTheme());
}
showThemeAround();
subscribeTheme(showThemeAround);
trackPointerFocus(document);
refuseStrayFiles(window);

function unsupportedEnvironment(): StartupRequirement {
  if (hasAndroidPickerHandoff()) return "updateAndroidWebView";
  if (window.piikNativeWindow) return "updateWindowsWebView";
  return "updateBrowser";
}

/** Whether the browser has the popovers the pages rely on. The first versions with them also refuse to hide one that is not shown. */
function hasPopovers(): boolean {
  const probe = document.createElement("div");
  if (typeof probe.showPopover !== "function") return false;
  probe.popover = "auto";
  try { probe.hidePopover(); return true; } catch { return false; }
}

function loadPage(): ComponentType | StartupRequirement | Promise<ComponentType> {
  const notFound = document.querySelector('meta[name="piik-page"][content="not-found"]');
  const launcher = location.pathname === "/app" || location.pathname === "/app/";
  if (notFound) return PageNotFound;

  if (!launcher && typeof WebAssembly === "undefined") return "allowWebAssembly";
  if (!launcher && !globalThis.isSecureContext) return "secureAddress";
  // A browser with native popovers also has the dialogs, abort signals and random IDs the pages use.
  if (!hasPopovers()) return unsupportedEnvironment();
  return loadSupportedPage(launcher);
}

async function loadSupportedPage(launcher: boolean): Promise<ComponentType> {
  if (window.piikNativeWindow) await import("./ui/native-window");
  if (hasAndroidPickerHandoff()) document.documentElement.dataset.piikAndroidWindow = "";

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
  // Preload the browser room runtime alongside ChannelPage so a mirror drop or stall on room-host/piik_browser
  // is still covered by the startup mirror fallback before the page renders and consumes invitation state.
  const [{ ChannelPage }] = await Promise.all([
    import("./pages/ChannelPage"),
    loadRoomHosting(),
  ]);
  return ChannelPage;
}

void mountApp(loadPage);
