import { useCopy } from "../../ui/copy";
import { PageStatus } from "./PageStatus";
import { Btn, Cap } from "./primitives";

export type StartupRequirement = "updateBrowser" | "updateAndroidWebView" | "updateWindowsWebView" | "allowWebAssembly" | "secureAddress";

export function StartupFailure({ requirement }: { requirement?: StartupRequirement }) {
  return <FailurePanel missing={false} requirement={requirement} />;
}

export function PageNotFound() {
  return <FailurePanel missing />;
}

function FailurePanel({ missing, requirement }: { missing: boolean; requirement?: StartupRequirement }) {
  const { t } = useCopy();
  const detail = missing ? t("navigation.askInvitation") : t(`startup.${requirement ?? "retry"}`);
  return <div className="lr-app">
    <main className="lr-join">
      <PageStatus title={t(missing ? "navigation.linkUnavailable" : "startup.failed")}>
        <p role="alert">{detail}</p>
        {requirement === "updateAndroidWebView" &&
          <a className="lr-btn is-primary" href="piik://open-browser"><Cap k="startup.openInBrowser" /></a>}
        {missing ? <a className="lr-btn is-primary" href="/"><Cap k="client.connect.openSite" /></a>
          : !requirement && <Btn tone="primary" icon="refresh" title="common.refresh" cap="common.refresh"
          onClick={() => window.location.reload()} />}
      </PageStatus>
    </main>
  </div>;
}
