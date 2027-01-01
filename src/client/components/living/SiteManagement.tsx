import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DisclosureSummary, BackButton, Btn } from "./primitives";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { protectFormComposition } from "../../ui/shortcut-key";
import { completeSiteAddress, invalidSiteAddressMessage, isQuickTunnelAddress, siteEntryError, siteEntryURL } from "../../lib/site-address";
import { useSiteEntryError } from "../../lib/launcher-redirects";
import type { SiteBookmark } from "../../lib/site-address";
import { SiteRow, siteAddress } from "./SiteRow";
import { ChannelInlineConfirm } from "../../channel/components/ChannelInlineConfirm";
import { ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import "./site-management.css";

export type BookmarkDraft = { id?: string; name: string; origin: string };

function WebsitePermissions({ busy, reset }: { busy: boolean; reset(): Promise<void> }) {
  const { t } = useCopy();
  const [result, setResult] = useState<"pending" | "reset">();
  async function resetPermissions(): Promise<void> {
    setResult("pending");
    try {
      await reset();
      setResult("reset");
    } catch {
      setResult(undefined);
    }
  }
  return <section className="lr-site-section">
    <h4><Glyph name="microphone" size={18} /><span>{t("client.sites.websitePermissions")}</span></h4>
    <p>{t("client.sites.websitePermissionsHint")}</p>
    <div className="lr-site-consent">
      <Btn icon="refresh" size="compact" title="client.sites.resetWebsitePermissions" cap="client.sites.resetWebsitePermissions"
        busy={result === "pending"} disabled={busy || result === "pending"} onClick={() => void resetPermissions()} />
      <p className="lr-site-status lr-site-permissions-result" role="status">{result === "reset" &&
        <><Glyph name="check" size={16} /><span>{t("client.sites.websitePermissionsReset")}</span></>}</p>
    </div>
  </section>;
}

export interface SiteManagementProps {
  bookmarks: readonly SiteBookmark[];
  sites: readonly string[];
  currentOrigin?: string;
  /** Channels this device has opened that are not saved, or were saved from this list, the one just left first. */
  visited?: readonly string[];
  /** What the App opens when it starts: "" for the launcher, "owned" for its own channel, or another channel's address. */
  startup: string;
  ownedSites: readonly string[];
  localSite?: string;
  /** The local channel's public addresses with their controls: the temporary one and the tunnel node's. */
  publicAddress?: ReactNode;
  busy: boolean;
  accessError?: { site: string | null; message: string };
  onSave(draft: BookmarkDraft): Promise<void>;
  onRemove(id: string): Promise<void>;
  onApprove(origin: string): Promise<void>;
  onRevoke(origin: string): Promise<void>;
  onResetWebsitePermissions?(origin: string): Promise<void>;
  onOpen(origin: string): void;
}

/**
 * One site identity, with independent bookmark, device-consent and startup effects. With `onDone` it is its own dialog:
 * saving a new channel is a form over the launcher, and managing one is a settings sheet beside it. `launcher` lists
 * only the channels of its place: this device's own and the saved ones in the sidebar, the visited ones elsewhere.
 */
export function SiteManagement({ bookmarks, sites, currentOrigin, visited = [], initialOrigin, adding, onDone, launcher, startup, ownedSites, localSite,
  publicAddress, addressEntry, grantsOnOpen, busy: ownerBusy, accessError, onSave, onRemove, onApprove, onRevoke, onResetWebsitePermissions, onOpen
}: SiteManagementProps & { grantsOnOpen?: boolean; initialOrigin?: string; adding?: boolean; onDone?(): void; launcher?: { place: "sidebar" | "rail" | "visited"; manage(origin: string): void; managing?: string }; addressEntry?: { origin: string; back(): void; returnFocus(): HTMLElement | null } }) {
  const { t } = useCopy();
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const accessStatus = useRef<HTMLSpanElement>(null);
  const kept = launcher?.place === "visited" ? [] : [...new Set([...(localSite ? [localSite] : []), ...bookmarks.map(site => site.origin)])];
  const origins = [...kept, ...visited];
  const focusReturn = useRef<{ origin?: string; index: number; target?(): HTMLElement | null } | null>(initialOrigin
    ? { origin: initialOrigin, index: origins.indexOf(initialOrigin) } : adding ? { index: -1 } : null);
  const savedDraft = (origin?: string): BookmarkDraft => bookmarks.find(site => site.origin === origin) ?? { name: "", origin: origin ?? currentOrigin ?? "" };
  const [detail, setDetail] = useState<{ origin?: string; draft: BookmarkDraft; fromAddress?: boolean } | undefined>(() =>
    initialOrigin ? { origin: initialOrigin, draft: savedDraft(initialOrigin) } : adding ? { draft: savedDraft() } : undefined);
  const [pending, setPending] = useState<"save" | "remove" | "access">();
  const [bookmarkError, setBookmarkError] = useSiteEntryError();
  const busy = ownerBusy || pending !== undefined;
  const saved = detail && savedDraft(detail.origin);
  const draftChanged = Boolean(detail && saved && (detail.draft.name !== saved.name || detail.draft.origin !== saved.origin));
  const draftURL = detail ? siteEntryURL(detail.draft.origin) : null;
  const temporary = isQuickTunnelAddress(draftURL);
  // A link to the running site's address can be visited while a bookmark draft is open.
  const selected = addressEntry?.origin ?? detail?.origin;
  const selectedBookmark = bookmarks.find(site => site.origin === selected);
  const canSaveBookmark = !temporary || selectedBookmark?.origin === draftURL?.origin;
  const automatic = Boolean(selected && selected === localSite);
  const isLocal = (origin: string) => origin === localSite || ownedSites.includes(origin);
  const selectedLocal = selected && isLocal(selected);
  const selectedName = selectedBookmark?.name || (selectedLocal ? t("client.sites.localChannel") : undefined);
  const siteDetails = !addressEntry || automatic && Boolean(publicAddress);
  const approved = automatic || Boolean(selected && sites.includes(selected));
  const opensOnStart = (origin: string) => startup === "owned" ? ownedSites.includes(origin) : origin === startup;
  useLayoutEffect(() => {
    if (addressEntry && !detail && automatic && publicAddress) {
      edit(addressEntry.origin, true);
    } else if (!addressEntry && detail?.fromAddress) back();
  }, [addressEntry?.origin, localSite, Boolean(publicAddress)]);
  useLayoutEffect(() => {
    if (detail || addressEntry) {
      if (addressEntry && !detail) focusReturn.current = { origin: selected, index: origins.indexOf(addressEntry.origin), target: addressEntry.returnFocus };
      // As its own dialog, the dialog starts focus at its title and returns it to the trigger.
      if (!onDone) panel.current?.querySelector<HTMLElement>(addressEntry ? "[data-address-heading]" : ".lr-site-detail-heading")?.focus();
    } else if (focusReturn.current) {
      const previous = focusReturn.current;
      focusReturn.current = null;
      const index = previous.origin && origins.includes(previous.origin) ? origins.indexOf(previous.origin) : Math.min(previous.index, origins.length - 1);
      (previous.target?.() ?? panel.current?.querySelector<HTMLElement>(index >= 0 ? `[data-site-index="${index}"] .lr-site-row-manage` : "[data-site-add] button"))?.focus();
    }
  }, [Boolean(detail), addressEntry?.origin]);
  function edit(origin?: string, fromAddress = false) {
    focusReturn.current = { origin, index: origin ? origins.indexOf(origin) : -1 };
    setBookmarkError(undefined);
    setDetail({ origin, fromAddress, draft: savedDraft(origin) });
  }
  function back() {
    if (onDone) { onDone(); return; }
    if (addressEntry) {
      addressEntry.back();
      if (!detail?.fromAddress) return;
    }
    setDetail(undefined);
    setBookmarkError(undefined);
  }
  async function save(remove = false, draft = detail?.draft) {
    if (!draft || busy || !remove && !canSaveBookmark) return;
    const url = siteEntryURL(draft.origin);
    if (!remove && !url) { setBookmarkError(invalidSiteAddressMessage(draft.origin)); return; }
    setPending(remove ? "remove" : "save");
    setBookmarkError(undefined);
    try {
      if (remove && draft.id) await onRemove(draft.id);
      else if (url) {
        await onSave({ ...draft, name: draft.name.trim(), origin: url.origin });
        // The old origin can remain as an independently approved site.
        if (focusReturn.current) focusReturn.current.origin = url.origin;
      }
      if (!detail) return;
      if (addressEntry) addressEntry.back();
      if (onDone) onDone();
      else setDetail(undefined);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      const detail = error instanceof Error ? error.message : undefined;
      setBookmarkError(detail === "bookmark_exists" ? "client.bookmarks.duplicate" : detail === "App bookmarks could not be read"
        ? "client.bookmarks.loadFailed" : siteEntryError(detail) ?? "client.connect.saveFailed");
    } finally { setPending(undefined); }
  }
  // The changed button leaves with the change, so the focus goes to the state it changed. A failure is the caller's accessError.
  const accessAction = (work: Promise<void>) => {
    const status = accessStatus.current;
    setPending("access");
    void work.finally(() => setPending(undefined)).then(() => status?.focus(), () => {});
  };
  // This device's own channel always has its place in the list, and its address leads nowhere once it stops. One saved
  // earlier can still be edited and removed.
  const canBookmark = !automatic || selectedBookmark !== undefined;
  const bookmarkForm = detail && siteDetails && canBookmark && selected === detail.origin && <form className="lr-site-form" onKeyDownCapture={protectFormComposition} onSubmit={event => { event.preventDefault(); void save(); }}>
    <label><span>{t("client.bookmarks.name")}</span><span className="lr-input"><Glyph name="pencil" size={18} /><input autoComplete="off" maxLength={40} disabled={busy} value={detail.draft.name} onChange={event => setDetail({ ...detail, draft: { ...detail.draft, name: event.target.value } })} /></span></label>
    <label><span>{t("client.connect.siteAddress")}</span><span className="lr-input"><Glyph name="globe" size={18} /><input inputMode="url" autoComplete="url" autoCapitalize="none" spellCheck={false} dir="ltr" required placeholder="https://friends.example" disabled={busy} value={detail.draft.origin}
      onBlur={() => setDetail({ ...detail, draft: { ...detail.draft, origin: completeSiteAddress(detail.draft.origin) } })}
      onChange={event => {
        setBookmarkError(undefined);
        setDetail({ ...detail, draft: { ...detail.draft, origin: event.target.value } });
      }} /></span></label>
    <p aria-live="polite">{t(temporary ? "client.bookmarks.temporaryAddress" : "client.bookmarks.addressHint")}</p>
    <div className="lr-site-form-actions">{detail.draft.id && <Btn icon="trash" tone="danger" size="compact" title="client.bookmarks.remove" cap="client.bookmarks.remove" disabled={busy} busy={pending === "remove"} onClick={() => void save(true)} />}{canSaveBookmark && <Btn icon="check" type="submit" tone="primary" size="compact" title="client.bookmarks.save" cap="client.bookmarks.save" disabled={busy} busy={pending === "save"} />}</div>
  </form>;
  // A row says only what sets it apart: its list already says whether the channel is saved.
  const rows = (list: readonly string[], start = 0) => <ul className="lr-site-list">{list.map((origin, index) => {
    const bookmark = bookmarks.find(site => site.origin === origin);
    const grant = grantsOnOpen && origin !== localSite && !sites.includes(origin);
    const statuses = ([
      [grant, "lock", "client.bookmarks.allowAndOpen"],
      [opensOnStart(origin), "play", "client.sites.startup"],
      [origin === currentOrigin, "window", "client.sites.current"],
    ] as const).filter(([shown]) => shown);
    return <li key={origin} data-site-index={start + index} data-current={origin === currentOrigin || undefined}>
      <SiteRow grant={grant} sidebar={launcher?.place === "sidebar"} compact={launcher?.place === "rail"} local={isLocal(origin)} name={bookmark?.name} origin={origin} disabled={busy} settingsOpen={launcher?.managing === origin} bookmarked={!!bookmark}
        onOpen={() => onOpen(origin)} onManage={() => launcher ? launcher.manage(origin) : edit(origin)}
        onBookmark={list === visited && !isQuickTunnelAddress(siteEntryURL(origin)) ? () => void save(!!bookmark, savedDraft(origin)) : undefined}
        statuses={statuses.map(([, icon, label]) => ({ icon, label: t(label) }))} />
    </li>;
  })}</ul>;
  // Managing one channel beside the launcher is a sheet the channel titles, as room and channel settings are: by its
  // name, or by its address written as the row that opened the sheet writes it.
  const asSheet = onDone && !adding;
  const page = <section ref={panel} className={launcher ? "lr-site-management" : "c3-settings-panels lr-site-management"} aria-label={t(launcher?.place === "visited" ? "client.sites.visited" : "client.sites.title")} aria-busy={busy}>
    {detail || addressEntry ? <>
      {!onDone && <div className="lr-site-back"><BackButton onClick={back} disabled={busy} /></div>}
      {/* Under the sheet's title only the address a name hides is new. On its own page the identity heads the page. */}
      {asSheet ? selectedName && <p className="lr-site-detail-address"><Glyph name={selectedLocal ? "display" : "globe"} size={18} /><span dir="ltr">{siteAddress(selected!, !!selectedLocal)}</span></p>
        : <div className="lr-site-detail-heading" tabIndex={-1}>
          <Glyph name={selectedLocal ? "display" : "globe"} size={22} /><div><h3>{selected ? selectedName || selected : t("client.bookmarks.add")}</h3>{selected && selectedName && <span dir="ltr">{selected}</span>}</div>
        </div>}
      {(addressEntry || automatic && publicAddress) && <section className="lr-site-section">
        <h4 data-address-heading tabIndex={addressEntry ? -1 : undefined}><Glyph name="link" size={18} /><span>{t("client.launch.link")}</span></h4>
        {automatic && publicAddress ? publicAddress : <p role="status">{t("client.launch.address.notHostedHere")}</p>}
      </section>}
      {siteDetails && selected && <section key={`access:${selected}`} className="lr-site-section">
        <h4><Glyph name="lock" size={18} /><span>{t("client.sites.appAccess")}</span></h4>
        <p>{t(automatic ? "client.sites.automaticHint" : "client.sites.appHint")}</p>
        <div className="lr-site-consent"><span ref={accessStatus} tabIndex={-1} className="lr-site-status" role="status"><Glyph name={approved ? "check" : "lock"} size={18} /><span>{t(automatic ? "client.sites.automatic" : approved ? "client.sites.allowed" : "client.sites.notAllowed")}</span></span>
          {!automatic && (approved ? <ChannelInlineConfirm label={t("client.sites.revoke")} question={t("client.sites.revokeNote")} disabled={busy}
            onConfirm={() => accessAction(onRevoke(selected))} /> : <Btn icon="check" size="compact" title="client.sites.allow" cap="client.sites.allow"
            disabled={busy} busy={pending === "access"} onClick={() => accessAction(onApprove(selected))} />)}</div>
      </section>}
      {bookmarkForm && (selected ? <details key={`bookmark:${selected}`} className="lr-site-section lr-client-access-options lr-site-bookmark">
        <DisclosureSummary>{t(selectedBookmark ? "client.bookmarks.edit" : "client.bookmarks.add")}</DisclosureSummary>
        {bookmarkForm}
      </details> : bookmarkForm)}
      {bookmarkForm && bookmarkError && <p className="c3-settings-error" role="alert">{t(bookmarkError)}</p>}
      {siteDetails && selected && onResetWebsitePermissions &&
        <WebsitePermissions key={selected} busy={busy} reset={() => onResetWebsitePermissions(selected)} />}
    </> : <>
      {!launcher && <header className="lr-site-list-header"><p>{t("client.sites.hint")}</p><span data-site-add><Btn id={`${id}-add`} icon="plus" size="compact" title="client.bookmarks.add" cap="client.bookmarks.add" disabled={busy} onClick={() => edit()} /></span></header>}
      {kept.length ? rows(kept) : !launcher ? <p className="lr-site-empty">{t("client.sites.empty")}</p> : launcher.place === "sidebar" && <div className="lr-site-empty is-slot">
        <span className="lr-site-row-symbol" aria-hidden="true"><Glyph name="star" size={16} /></span>
        <div>
          <strong>{t("client.sites.empty")}</strong>
          <p>{t("client.sites.emptyHint")}</p>
        </div>
      </div>}
      {visited.length > 0 && <>
        <h3 className="lr-site-visited-heading">{t("client.sites.visited")}</h3>
        {rows(visited, kept.length)}
        {bookmarkError && <p className="c3-settings-error" role="alert">{t(bookmarkError)}</p>}
      </>}
    </>}
    {siteDetails && accessError && accessError.site === selected &&
      <p className="c3-settings-error" role="alert">{accessError.message}</p>}
  </section>;
  if (!onDone) return page;
  // A click outside closes the sheet unless the bookmark has unsaved edits, as room and channel settings do.
  return adding
    ? <ChannelSettingsDialog compact title={t("client.bookmarks.add")} closeDisabled={busy} onClose={onDone}>{page}</ChannelSettingsDialog>
    : <ChannelSettingsDialog sheet dismissOnBackdrop={!busy && !draftChanged} title={selectedName || siteAddress(selected!)}
      caption={t("client.sites.manage")} closeDisabled={busy} onClose={onDone}>{page}</ChannelSettingsDialog>;
}
