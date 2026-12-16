import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { Tooltip } from "./Tooltip";
import { Glyph } from "../../ui/icons";
import { Btn } from "./primitives";
import { useCopy } from "../../ui/copy";
import { absoluteURL } from "../../lib/absolute-url";
import "./site-row.css";

/** A site's address as the launcher writes it: an https site by its host, a local or other site by its whole origin. */
export function siteAddress(origin: string, local = false) {
  const url = absoluteURL(origin);
  return !local && url?.protocol === "https:" ? url.host : origin;
}

/** The row opens a site. Its trailing action opens that site's details, and the row stays marked while they are open. */
export function SiteRow({ name: bookmarkName, local, origin, statuses, disabled, compact = false, settingsOpen = false, onOpen, onManage, onBookmark }: {
  name?: string;
  local?: boolean;
  origin: string;
  statuses?: ReactNode;
  disabled?: boolean;
  compact?: boolean;
  settingsOpen?: boolean;
  onOpen(): void;
  onManage(): void;
  onBookmark?(): void;
}) {
  const { t } = useCopy();
  const name = bookmarkName || (local ? t("client.sites.localChannel") : undefined);
  const statusId = useId();
  const open = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    const entry = open.current;
    if (disabled || !restoreFocus.current || !entry) return;
    restoreFocus.current = false;
    if (!onBookmark && entry.ownerDocument.activeElement === entry.ownerDocument.body) entry.focus({ preventScroll: true });
  }, [disabled, onBookmark]);
  const address = siteAddress(origin, local);
  const initial = Array.from(name?.trim() || absoluteURL(origin)?.hostname || origin)[0];
  const symbol = local ? <Glyph name="display" size={20} />
    : !name && /^[0-9\[]/.test(initial) ? <Glyph name="globe" size={20} /> : initial;
  return <div className="lr-site-row lr-embedded-actions" data-compact={compact || undefined} data-settings-open={settingsOpen || undefined}>
    <Tooltip className="lr-site-row-entry" {...(compact ? { text: local ? name + "\n" + address : name || address } : { overflow: { text: address, selector: ".lr-site-row-address" } })}>
      <button ref={open} className="lr-site-row-open" type="button" disabled={disabled} onClick={onOpen}
        aria-label={`${t("client.bookmarks.open")} ${name ? `${name}, ${origin}` : origin}`} aria-describedby={!compact && statuses ? statusId : undefined}>
        <span className="lr-site-row-symbol" aria-hidden="true">{symbol}</span>
        {!compact && <span className="lr-site-row-identity">
          {name && <strong>{name}</strong>}
          <span className="lr-site-row-address" dir="ltr">{address}</span>
          {statuses && <span id={statusId}>{statuses}</span>}
        </span>}
      </button>
    </Tooltip>
    {!compact && onBookmark && <Btn className="lr-site-row-manage" icon="star" size="compact" quiet textTooltip disabled={disabled}
      title={{ text: `${t("client.bookmarks.add")} ${name || address}` }} onClick={() => { restoreFocus.current = true; onBookmark(); }} />}
    {!compact && <Btn className="lr-site-row-manage" icon="sliders" size="compact" quiet textTooltip disabled={disabled}
      title={{ text: `${t("client.sites.manage")} ${name || origin}` }} expanded={settingsOpen} hasPopup="dialog" onClick={onManage} />}
  </div>;
}
