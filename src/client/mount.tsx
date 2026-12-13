import { Component, StrictMode, Suspense, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { StartupFailure, type StartupRequirement } from "./components/living/StartupFailure";
import { PageLoading } from "./components/living/WaitingStatus";
import { installDeferredModuleFailureTracking } from "./lib/deferred-module-failure";
import "./styles.css";

class StartupBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <StartupFailure /> : this.props.children; }
}

export async function mountApp(loadPage: () => Promise<ComponentType | StartupRequirement>): Promise<void> {
  installDeferredModuleFailureTracking();
  const container = document.getElementById("root");
  if (!container) throw new Error("Application root was not found");
  const root = createRoot(container);
  const loading = <div className="lr-app"><main className="lr-join"><PageLoading label="common.loading" /></main></div>;
  const render = (content: ReactNode) => root.render(<StrictMode><StartupBoundary>
    <Suspense fallback={loading}>{content}</Suspense>
  </StartupBoundary></StrictMode>);

  render(loading);
  document.getElementById("entry-failure")?.remove();
  try {
    const Page = await loadPage();
    render(typeof Page === "string" ? <StartupFailure requirement={Page} /> : <Page />);
  } catch (error) {
    console.error("Could not initialize page", error);
    render(<StartupFailure />);
  }
}
