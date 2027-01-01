import { useSyncExternalStore } from "react";
import { observeWriterDownload, writerDownload } from "../../../../crates/browser/src/writer-download";
import { Btn, Notice } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";

/** A retry replaces only the download. The action waiting on it still runs once. */
export function WriterWait() {
  const { t } = useCopy();
  const attempt = useSyncExternalStore(observeWriterDownload, writerDownload, () => undefined);
  const long = useLongWait(attempt?.since);
  if (!long || !attempt) return null;
  return <Notice bar tone="busy" icon="loader" role="group"
    action={<Btn icon="refresh" size="compact" title="common.retry" cap="common.retry" onClick={attempt.retry} />}>
    <span className="lr-notice-message" role="status">{t("room.hosting.loading")}</span>
  </Notice>;
}
