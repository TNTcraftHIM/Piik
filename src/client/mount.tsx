import { Component, StrictMode, Suspense, type ComponentType, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PageNotFound, StartupFailure, type StartupRequirement } from "./components/living/StartupFailure";
import { StartupLoading } from "./components/living/WaitingStatus";
import { recordPageLoad } from "./lib/debug";
import { installDeferredModuleFailureTracking, isDeferredModuleFailure } from "./lib/deferred-module-failure";
import { leaveMirror } from "./lib/verified-asset";
import { ensureCurrentLocale } from "./ui/copy";
import "./styles.css";

export function startupErrorDetail(error: unknown): string | undefined {
  const raw = error instanceof Error
    ? (error.name && error.message && !error.message.startsWith(error.name)
      ? `${error.name}: ${error.message}`
      : error.message || error.name)
    : typeof error === "string" ? error : undefined;
  const text = raw?.replace(/([?#])[^\s)"']+/g, "$1…").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 240) : undefined;
}

class StartupBoundary extends Component<{ children: ReactNode }, { failed: boolean; detail?: string }> {
  state: { failed: boolean; detail?: string } = { failed: false };
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, detail: startupErrorDetail(error) };
  }
  render() { return this.state.failed ? <StartupFailure detail={this.state.detail} /> : this.props.children; }
}

export async function mountApp(
  loadPage: () => ComponentType | StartupRequirement | Promise<ComponentType>,
): Promise<void> {
  const container = document.getElementById("root");
  if (!container) throw new Error("Application root was not found");
  // The entry module runs after its stylesheet. A failed or empty sheet
  // collapses the room shell, so keep index.html's independent reload action.
  if (!getComputedStyle(container).getPropertyValue("--piik-entry-styles").trim()) {
    window.__piikBootReady?.();
    window.__piikShowEntryFailure?.();
    return;
  }
  installDeferredModuleFailureTracking();
  const root = createRoot(container);
  const loading = <StartupLoading />;
  const render = (content: ReactNode) => root.render(<StrictMode><StartupBoundary>
    <Suspense fallback={loading}>{content}</Suspense>
  </StartupBoundary></StrictMode>);

  // A panel in sight gives way within one frame, and so does the game it holds. A quick entry, which never showed the
  // panel, keeps React's normal scheduling.
  const panel = document.getElementById("entry-failure"), shown = !!panel && !panel.hidden;
  window.__piikEndEntryGame?.();
  panel?.remove();
  if (shown) flushSync(() => render(loading));
  else render(loading);
  try {
    const pageOrPromise = loadPage();
    if (typeof pageOrPromise === "string") {
      render(<StartupFailure requirement={pageOrPromise} />);
      return;
    }
    if (pageOrPromise === PageNotFound) {
      render(<PageNotFound />);
      return;
    }
    // Attach a settlement handler immediately so a fast locale failure while a
    // slower page module is still loading cannot trigger unhandledrejection.
    const localeResult = ensureCurrentLocale().then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const Page = await pageOrPromise;
    const loaded = await localeResult;
    if (!loaded.ok) throw loaded.error;
    render(<Page />);
  } catch (error) {
    // A module the mirror dropped gives way to the page's own copy; any other failure is the page's own.
    if (window.__PIIK_ASSETS__ && isDeferredModuleFailure(error) && leaveMirror()) return;
    console.error("Could not initialize page", error);
    render(<StartupFailure detail={startupErrorDetail(error)} />);
  } finally {
    recordPageLoad();
    window.__piikBootReady?.();
  }
}
