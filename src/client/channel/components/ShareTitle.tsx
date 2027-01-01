import type { ReactNode } from "react";
import { Tooltip } from "../../components/living/Tooltip";
import type { ShareDisplayTitle } from "../presentation";

/** A share's name. Where it is cut short, its number stays whole and a tooltip says all of it. `within` places the name
    inside a control. */
export function ShareTitleText({ title, displayTitle, className, within }: {
  title: string; displayTitle?: ShareDisplayTitle; className?: string; within?(name: ReactNode): ReactNode;
}) {
  const name = displayTitle?.suffix ? <strong className="c3-numbered-share-title">
    <span className="c3-share-title-base">{displayTitle.base}</span><span>{displayTitle.suffix}</span>
  </strong> : <strong>{title}</strong>;
  return <Tooltip className={className} overflow={{ text: title, selector: displayTitle?.suffix ? ".c3-share-title-base" : "strong" }}>
    {within ? within(name) : name}
  </Tooltip>;
}
