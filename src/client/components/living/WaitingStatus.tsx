import { useRef } from "react";
import { playful, useCopy, type CopyKey } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { useRotatingText } from "../../ui/use-text-rotation";
import { GuideLink } from "../GuideLink";
import { PageStatus } from "./PageStatus";
import { BrandLoader } from "./BrandMark";
import { Btn } from "./primitives";

/** Decoration beside a literal status; it never describes operation progress. */
export function WaitingCaption({ still = false }: { still?: boolean }) {
  const { lang } = useCopy();
  const captionRef = useRef<HTMLSpanElement>(null);
  const line = useRotatingText<string>(playful(lang).waiting,
    lang, { element: captionRef, still });
  if (!line) return null;
  return <span className="lr-waiting-caption" ref={captionRef} aria-hidden="true">
    <span key={line}>{line}</span>
  </span>;
}

export function LoadingStatus({ label, vars, still = false, waitingCaption = false, compact = false }: {
  label: CopyKey; vars?: Record<string, string>; still?: boolean; waitingCaption?: boolean; compact?: boolean;
}) {
  const { t } = useCopy();
  const message = t(label, vars);
  return <div className={compact ? "lr-loading is-compact" : "lr-loading"} role="status" aria-label={message}>
    <BrandLoader still={still} />
    <span>{message}</span>
    {waitingCaption && <WaitingCaption still={still} />}
  </div>;
}

export function PageLoading({ label, waitingCaption, still }: { label: CopyKey; waitingCaption?: boolean; still?: boolean }) {
  const { t } = useCopy();
  return <div role="status" aria-label={t(label)}><PageStatus title={t(label)} waiting={<BrandLoader still={still} />}>
    {waitingCaption || label === "common.loading" ? <WaitingCaption still={still || !waitingCaption} /> : null}
  </PageStatus></div>;
}

/** The wait for the page's own files, which has no deadline. It counts from when the page was opened, like the panel in index.html it replaces. */
export function StartupLoading() {
  const { t } = useCopy();
  const slow = useLongWait(0);
  return <div className="lr-app"><main className="lr-join">{slow
    ? <PageStatus title={t("common.loading")} waiting={<BrandLoader />} help={<GuideLink topic="troubleshooting" label="help.troubleshooting" />}>
        <p role="status">{t("common.waitingLong")}</p>
        <Btn icon="refresh" title="common.refresh" cap="common.refresh" onClick={() =>
          window.__piikRetryEntry ? window.__piikRetryEntry() : window.location.reload()} />
      </PageStatus>
    : <PageLoading label="common.loading" />}</main></div>;
}
