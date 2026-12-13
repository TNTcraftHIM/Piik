import { useId, type ReactNode } from "react";
import { Tooltip } from "./Tooltip";
import { Btn } from "./primitives";
import { useCopy } from "../../ui/copy";
import { absoluteURL } from "../../lib/absolute-url";
import "./site-row.css";

/** The row opens a site. Its trailing action opens that site's details. */
export function SiteRow({ name, origin, statuses, disabled, compact = false, onOpen, onManage }: {
  name?: string;
  origin: string;
  statuses?: ReactNode;
  disabled?: boolean;
  compact?: boolean;
  onOpen(): void;
  onManage(): void;
}) {
  const { t } = useCopy();
  const statusId = useId();
  const url = absoluteURL(origin);
  const address = url?.protocol === "https:" ? url.host : origin;
  return <div className="lr-site-row lr-embedded-actions" data-compact={compact || undefined}>
    <Tooltip className="lr-site-row-entry" {...(compact ? { text: name || address } : { overflow: { text: address, selector: ".lr-site-row-address" } })}>
      <button className="lr-site-row-open" type="button" disabled={disabled} onClick={onOpen}
        aria-label={`${t("client.bookmarks.open")} ${name ? `${name}, ${origin}` : origin}`} aria-describedby={!compact && statuses ? statusId : undefined}>
        <span className="lr-site-row-symbol" aria-hidden="true">{Array.from(name?.trim() || url?.hostname || origin)[0]}</span>
        {!compact && <span className="lr-site-row-identity">
          {name && <strong>{name}</strong>}
          <span className="lr-site-row-address" dir="ltr">{address}</span>
          {statuses && <span id={statusId}>{statuses}</span>}
        </span>}
      </button>
    </Tooltip>
    {!compact && <Btn className="lr-site-row-manage" icon="sliders" size="compact" quiet textTooltip disabled={disabled}
      title={{ text: `${t("client.sites.manage")} ${name || origin}` }} onClick={onManage} />}
  </div>;
}
