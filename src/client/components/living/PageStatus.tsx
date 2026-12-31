import type { ReactNode } from "react";
import { GuideLink } from "../GuideLink";
import { Comic, type ComicKind } from "./Comic";

/** A whole-page wait or failure. A failure shows the scene of its cause and offers the troubleshooting guide unless its owner gives other help; a wait offers help only when its owner gives it. */
export function PageStatus({ title, titleId, waiting, scene = "warning", children, help }: {
  title: string; titleId?: string; waiting?: ReactNode; scene?: ComicKind; children?: ReactNode; help?: ReactNode;
}) {
  return <div className="lr-page-status">
    {waiting ?? <Comic kind={scene} theme="paper" tone="bad" motion="still" />}
    <h1 id={titleId}>{title}</h1>
    {children}
    {/* A startup failure has only the copy bundled with the entry. */}
    {help ?? (!waiting && <GuideLink topic="troubleshooting" label="help.troubleshooting" />)}
  </div>;
}
