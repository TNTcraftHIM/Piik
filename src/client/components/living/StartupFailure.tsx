import { useCopy } from "../../ui/copy";
import { Comic } from "./Comic";
import { Btn, Cap } from "./primitives";

export type StartupRequirement = "WebSocket" | "WebAssembly" | "crypto.randomUUID" | "secure-address"
  | "Popover" | "AbortController" | "TextEncoder" | "TextDecoder" | "ResizeObserver";

export function StartupFailure({ requirement }: { requirement?: StartupRequirement }) {
  return <FailurePanel missing={false} requirement={requirement} />;
}

export function PageNotFound() {
  return <FailurePanel missing />;
}

function FailurePanel({ missing, requirement }: { missing: boolean; requirement?: StartupRequirement }) {
  const { t } = useCopy();
  const detail = missing ? t("navigation.askInvitation")
    : requirement === "secure-address" ? t("startup.secureAddress")
    : requirement ? t("startup.missingCapability", { capability: requirement })
    : t("startup.retry");
  return <div className="lr-app">
    <main className="lr-join">
      <div className="lr-join-panel">
        <Comic kind="warning" theme="paper" tone="bad" />
        <div className="lr-access-text" role="alert">
          <h1>{t(missing ? "navigation.linkUnavailable" : "startup.failed")}</h1>
          <p>{detail}</p>
        </div>
        {missing ? <a className="lr-btn" href="/"><Cap k="client.connect.openSite" /></a>
          : <Btn icon="refresh" title="common.refresh" cap="common.refresh"
          onClick={() => window.location.reload()} />}
      </div>
    </main>
  </div>;
}
