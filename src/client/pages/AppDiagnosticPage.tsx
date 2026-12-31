import { useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../components/living/WaitingStatus";
import { Btn } from "../components/living/primitives";
import type { DownloadOutcome } from "../lib/download";
import { saveAppDiagnostic } from "../lib/diagnostic-export";
import { receiveLinkedDiagnostic } from "../lib/linked-diagnostic";
import { useCopy } from "../ui/copy";
import { diagnosticExportResult } from "../ui/diagnosis";
import { Glyph } from "../ui/icons";

export function AppDiagnosticPage() {
  const { t } = useCopy();
  const [state, setState] = useState<DownloadOutcome>();
  const retireRequest = useRef<() => void>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const receive = receiveLinkedDiagnostic(signal, (archive, reply) => {
      if (!archive) { setState("failed"); return; }
      saveAppDiagnostic(archive, signal, state => { setState(state); reply(state); });
    });
    if (!receive) setState("failed");
    const retire = (cancelled: boolean) => {
      receive?.(cancelled);
      controller.abort();
    };
    retireRequest.current = () => retire(true);
    window.addEventListener("pagehide", () => retire(false), { once: true, signal });
    return () => {
      retireRequest.current = undefined;
      controller.abort();
    };
  }, []);
  const label = state && diagnosticExportResult(state, "popup");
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
