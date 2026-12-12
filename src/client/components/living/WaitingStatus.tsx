import { useRef } from "react";
import { locales } from "../../locales";
import { useCopy, type CopyKey } from "../../ui/copy";
import { useRotatingText } from "../../ui/use-text-rotation";
import { PageStatus } from "./PageStatus";
import { BrandLoader } from "./BrandMark";

/** Decoration beside a literal status; it never describes operation progress. */
export function WaitingCaption({ still = false }: { still?: boolean }) {
  const { lang } = useCopy();
  const captionRef = useRef<HTMLSpanElement>(null);
  const line = useRotatingText<string>(locales[lang].playful.waiting,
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
