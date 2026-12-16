import { useCopy } from "../../ui/copy";
import { hasAndroidPickerHandoff } from "../../native/activation";
import { isLoopbackPage } from "../../native/discovery";
import { PageStatus } from "./PageStatus";
import { Btn, Cap, DisclosureSummary } from "./primitives";

export type StartupRequirement = "updateBrowser" | "updateAndroidWebView" | "updateWindowsWebView" | "allowWebAssembly" | "secureAddress";

export function StartupFailure({ requirement, detail }: { requirement?: StartupRequirement; detail?: string }) {
  return <FailurePanel missing={false} requirement={requirement} detail={detail} />;
}

export function PageNotFound() {
  return <FailurePanel missing />;
}

function FailurePanel({ missing, requirement, detail: technicalDetail }: { missing: boolean; requirement?: StartupRequirement; detail?: string }) {
  const { t } = useCopy();
  const detail = missing ? t("navigation.askInvitation") : t(`startup.${requirement ?? "retry"}`);
  const appLauncher = isLoopbackPage() && (location.pathname === "/app" || location.pathname === "/app/");
  const browserFallback = requirement === "updateAndroidWebView" || (
    requirement === "updateWindowsWebView" && window.piikNativeWindow === "integrated" && appLauncher
  ) || (!missing && !requirement && (hasAndroidPickerHandoff() || (window.piikNativeWindow === "integrated" && appLauncher)));
  const refreshAction = !missing && !requirement && <Btn tone="primary" icon="refresh" title="common.refresh" cap="common.refresh"
    onClick={() => window.location.reload()} />;
  const browserAction = browserFallback && <a className={refreshAction ? "lr-btn" : "lr-btn is-primary"} href="piik://open-browser">
    <Cap k="startup.openInBrowser" />
  </a>;
  return <div className="lr-app">
    <main className="lr-join">
      <PageStatus title={t(missing ? "navigation.linkUnavailable" : "startup.failed")}>
        <p role="alert">{detail}</p>
        {missing ? <a className="lr-btn is-primary" href="/"><Cap k="client.connect.openSite" /></a>
          : refreshAction && browserAction ? <div className="lr-page-status-actions">{refreshAction}{browserAction}</div>
          : <>{browserAction}{refreshAction}</>}
        {!missing && technicalDetail && <details className="lr-startup-detail">
          <DisclosureSummary>{t("startup.details")}</DisclosureSummary>
          <p><code>{technicalDetail}</code></p>
        </details>}
      </PageStatus>
    </main>
  </div>;
}
