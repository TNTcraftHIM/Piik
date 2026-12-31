import { useId } from "react";
import { Tooltip } from "./Tooltip";
import { Glyph, type GlyphName } from "../../ui/icons";
import { Btn } from "./primitives";
import { useCopy } from "../../ui/copy";
import { absoluteURL } from "../../lib/absolute-url";
import "./site-row.css";

/** A site's address as the launcher writes it: an https site by its host, a local or other site by its whole origin. */
export function siteAddress(origin: string, local = false) {
  const url = absoluteURL(origin);
  return !local && url?.protocol === "https:" ? url.host : origin;
}

/**
 * The row opens a site. Its trailing action opens that site's details, and the row stays marked while they are open.
 * With `onBookmark` a star before it saves the site, or gives up the saved one, and says which it is.
 */
export function SiteRow({ name: bookmarkName, grant, local, origin, statuses, sidebar, disabled, compact = false, settingsOpen = false, bookmarked = false, onOpen, onManage, onBookmark }: {
  name?: string;
  grant?: boolean;
  local?: boolean;
  origin: string;
  statuses: { icon: GlyphName; label: string }[];
  sidebar?: boolean;
  disabled?: boolean;
  compact?: boolean;
  settingsOpen?: boolean;
  bookmarked?: boolean;
  onOpen(): void;
  onManage(): void;
  onBookmark?(): void;
}) {
  const { t } = useCopy();
  const name = bookmarkName || (local ? t("client.sites.localChannel") : undefined);
  const statusId = useId();
  const address = siteAddress(origin, local);
  const action = t(grant ? "client.bookmarks.allowAndOpen" : "client.bookmarks.open");
  const compactHint = local || (grant && name) ? name + "\n" + address : name || address;
  const statusHint = sidebar && statuses.length ? statuses.map(status => status.label).join("\n") : undefined;
  const overflow = sidebar && name
    ? { text: name + "\n" + address, selector: ".lr-site-row-identity > strong, .lr-site-row-address" }
    : { text: address, selector: ".lr-site-row-address" };
  const initial = Array.from(name?.trim() || absoluteURL(origin)?.hostname || origin)[0];
  const symbol = local ? <Glyph name="display" size={20} />
    : !name && /^[0-9\[]/.test(initial) ? <Glyph name="globe" size={20} /> : initial;
  return <div className="lr-site-row lr-embedded-actions" data-compact={compact || undefined} data-settings-open={settingsOpen || undefined}>
    <Tooltip className="lr-site-row-entry" {...(compact ? { text: grant ? action + "\n" + compactHint : compactHint } : { text: statusHint, overflow })}>
      <button className="lr-site-row-open" type="button" disabled={disabled} onClick={onOpen}
        aria-label={`${action} ${name ? `${name}, ${origin}` : origin}`} aria-describedby={!compact && statuses.length ? statusId : undefined}>
        <span className="lr-site-row-symbol" aria-hidden="true">{symbol}</span>
        {!compact && <span className="lr-site-row-identity" data-sidebar={sidebar || undefined}>
          {name && <strong>{name}</strong>}
          <span className="lr-site-row-address" dir="ltr">{address}</span>
          {statuses.length > 0 && <span id={statusId} className="lr-site-statuses">
            {statuses.map(({ icon, label }) => <span key={icon} className="lr-site-status">
              <Glyph name={icon} size={14} /><span className={sidebar ? "visually-hidden" : undefined}>{label}</span>
            </span>)}
          </span>}
        </span>}
      </button>
    </Tooltip>
    {!compact && onBookmark && <Btn className="lr-site-row-manage" icon={bookmarked ? "starFilled" : "star"} size="compact" quiet textTooltip disabled={disabled}
      title={{ text: `${t(bookmarked ? "client.bookmarks.remove" : "client.bookmarks.add")} ${name || address}` }} onClick={onBookmark} />}
    {!compact && <Btn className="lr-site-row-manage" icon="settings" size="compact" quiet textTooltip disabled={disabled}
      title={{ text: `${t("client.sites.manage")} ${name || origin}` }} expanded={settingsOpen} hasPopup="dialog" onClick={onManage} />}
  </div>;
}
