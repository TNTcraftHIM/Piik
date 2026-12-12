import type { ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { diagnosisGuide } from "../../ui/diagnosis";
import { Comic, type ComicKind } from "./Comic";

/** A whole-page wait or failure. A failure shows the scene of its cause and offers the troubleshooting guide unless its owner gives other help; a wait offers help only when its owner gives it. */
export function PageStatus({ title, titleId, waiting, scene = "warning", children, help }: {
  title: string; titleId?: string; waiting?: ReactNode; scene?: ComicKind; children?: ReactNode; help?: ReactNode;
}) {
  const { t, lang } = useCopy();
  return <div className="lr-page-status">
    {waiting ?? <Comic kind={scene} theme="paper" tone="bad" motion="still" />}
    <h1 id={titleId}>{title}</h1>
    {children}
    {help ?? (!waiting && <a href={diagnosisGuide("troubleshooting", lang)} target="_blank" rel="noopener noreferrer">{t("help.troubleshooting")}</a>)}
  </div>;
}
