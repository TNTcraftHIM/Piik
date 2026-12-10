import { useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../components/living/WaitingStatus";
import { Btn } from "../components/living/primitives";
import { downloadAppDiagnostic } from "../lib/diagnostic-export";
import type { DownloadOutcome } from "../lib/download";
import { receiveLinkedDiagnostic, type AppDiagnosticFailure } from "../lib/linked-diagnostic";
import { useCopy, type CopyKey } from "../ui/copy";
import { Glyph } from "../ui/icons";

const resultLabels: Partial<Record<DownloadOutcome, CopyKey>> = {
  saved: "debug.saved",
  cancelled: "channel.attachment.downloadCancelled",
  dispatched: "channel.attachment.downloadSent",
  unconfirmed: "channel.attachment.downloadUnconfirmed",
  failed: "debug.exportFailed",
};

export function AppDiagnosticPage() {
  const { t } = useCopy();
  const [state, setState] = useState<DownloadOutcome>();
  const retireRequest = useRef<() => void>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let notifyClose: (() => void) | undefined;
    const retire = () => {
      controller.abort();
      notifyClose?.();
      notifyClose = undefined;
    };
    retireRequest.current = retire;
    window.addEventListener("pagehide", retire, { once: true, signal });
    if (!receiveLinkedDiagnostic(signal, (report, scope, reply) => {
      let partial = false;
      notifyClose = () => reply("cancelled", false);
      const failed = (failure?: AppDiagnosticFailure) => {
        if (signal.aborted) return;
        notifyClose = undefined;
        setState("failed");
        reply("unavailable", undefined, failure);
      };
      void downloadAppDiagnostic(report, { mode: "linked", scope }, signal, outcome => {
        if (signal.aborted) return;
        notifyClose = outcome === "requested" || outcome === "started" ? () => reply("unconfirmed", partial) : undefined;
        setState(outcome);
        reply(outcome, partial);
      }, value => { partial = value; }).then(failure => {
        if (failure) failed(failure);
      }, () => failed());
    })) setState("failed");
    return () => {
      retireRequest.current = undefined;
      controller.abort();
    };
  }, []);
  const label = state && resultLabels[state];
  const exit = label ? "common.close" : "common.cancel";
  return <div className="lr-app"><main className="lr-join lr-diagnostic-handoff">
    <section className="lr-page-status lr-floating-surface" aria-labelledby="diagnostic-title">
      <header>
        <Glyph name={state === "failed" ? "alert" : "arrowDown"} size={20} />
        <h1 id="diagnostic-title">{t("debug.export")}</h1>
      </header>
      {label ? <p role={state === "failed" ? "alert" : "status"}>{t(label)}</p>
        : <LoadingStatus compact label={state ? "channel.attachment.saving" : "common.loading"} />}
      <footer>
        <Btn size="compact" icon="x" title={exit} cap={exit} onClick={() => { retireRequest.current?.(); window.close(); }} />
      </footer>
    </section>
  </main></div>;
}
