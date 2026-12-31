import { useCopy } from "../../ui/copy";
import { browserOpening, hasAndroidPickerHandoff, launcherReturn } from "../../native/activation";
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
  // An App from before `piikOpenInBrowser` opens only its own launcher there.
  const browserFallback = !missing && (browserOpening() || appLauncher && window.top === window &&
    (window.piikNativeWindow === "integrated" || hasAndroidPickerHandoff()));
  const returnHome = appLauncher ? undefined : launcherReturn();
  const primaryAction = missing
    ? <a className="lr-btn is-primary" href="/"><Cap k="client.connect.openSite" /></a>
    : !requirement && <Btn tone="primary" icon="refresh" title="common.refresh" cap="common.refresh"
        onClick={() => window.location.reload()} />;
  const browserAction = browserFallback && <a className={primaryAction ? "lr-btn" : "lr-btn is-primary"} href="piik://open-browser">
    <Cap k="startup.openInBrowser" />
  </a>;
  const homeAction = returnHome && <Btn tone={primaryAction || browserAction ? undefined : "primary"} icon="arrowLeft"
    title="client.bookmarks.returnLauncher" cap="client.bookmarks.returnLauncher" onClick={returnHome} />;
  return <div className="lr-app">
    <main className="lr-join">
      <PageStatus title={t(missing ? "navigation.linkUnavailable" : "startup.failed")}>
        <p role="alert">{detail}</p>
        {[primaryAction, browserAction, homeAction].filter(Boolean).length > 1
          ? <div className="lr-page-status-actions">{primaryAction}{browserAction}{homeAction}</div>
          : <>{primaryAction}{browserAction}{homeAction}</>}
        {!missing && technicalDetail && <details className="lr-startup-detail">
          <DisclosureSummary>{t("startup.details")}</DisclosureSummary>
          <p><code>{technicalDetail}</code></p>
        </details>}
      </PageStatus>
    </main>
  </div>;
}
