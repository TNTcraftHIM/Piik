import { useId, type ReactNode } from "react";
import { Btn } from "./primitives";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import "./site-row.css";

/** A person knows a site by its host. The scheme is said only when it is not the secure one. */
function siteAddress(origin: string): string {
  const url = URL.canParse(origin) ? new URL(origin) : null;
  return url?.protocol === "https:" ? url.host : origin;
}

/** The row opens a site. Its trailing action opens that site's details. */
export function SiteRow({ name, origin, statuses, disabled, onOpen, onManage }: {
  name?: string;
  origin: string;
  statuses?: ReactNode;
  disabled?: boolean;
  onOpen(): void;
  onManage(): void;
}) {
  const { t } = useCopy();
  const statusId = useId();
  return <div className="lr-site-row lr-embedded-actions">
    <button className="lr-site-row-open" type="button" disabled={disabled} onClick={onOpen}
      aria-label={`${t("client.bookmarks.open")} ${name || origin}`} aria-describedby={statuses ? statusId : undefined}>
      <span className="lr-site-row-symbol"><Glyph name="globe" size={20} /></span>
      <span className="lr-site-row-identity">
        {name && <strong>{name}</strong>}
        <span className="lr-site-row-address" dir="ltr" title={origin}>{siteAddress(origin)}</span>
        {statuses && <span id={statusId}>{statuses}</span>}
      </span>
    </button>
    <Btn className="lr-site-row-manage" icon="sliders" size="compact" quiet textTooltip disabled={disabled}
      title={{ text: `${t("client.sites.manage")} ${name || origin}` }} onClick={onManage} />
  </div>;
}
