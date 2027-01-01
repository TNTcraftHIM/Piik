import { Fragment, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { BrandMark } from "../components/living/BrandMark";
import type { LauncherOpening } from "../components/living/LauncherWorkspace";
import { SiteManagement, type SiteManagementProps } from "../components/living/SiteManagement";
import { Btn } from "../components/living/primitives";
import { ChannelSettingsActions, ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { Glyph } from "../ui/icons";
import { recentEntry } from "../lib/app-launch";
import { useSiteEntryError } from "../lib/launcher-redirects";
import { useCopy } from "../ui/copy";
import { completeSiteAddress, invalidSiteAddressMessage, isQuickTunnelAddress, openLauncherSite, siteEntryError, siteEntryURL, type RedirectChoice } from "../lib/site-address";
import type { useSiteBookmarks } from "../lib/use-site-bookmarks";
import { debugSample, registerDebugCollector } from "../lib/debug";
import "../components/living/site-bookmarks.css";

function watchEntry(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}
const readAddressEntry = () => new URLSearchParams(location.hash.slice(1)).get("address");

type RedirectPrompt = {
  from: string; to: string; entry: string; finish(choice: RedirectChoice): void;
};

function RedirectDialog({ from, to, entry, finish, saving }: RedirectPrompt & { saving: boolean }) {
  const { t } = useCopy();
  const description = useId();
  const choice = useId();
  const hint = useId();
  const [remember, setRemember] = useState(false);
  const first = entry === from;
  const action = saving ? "client.redirect.saveOriginal" : "client.connect.openSite";
  return <ChannelSettingsDialog compact alert title={t(saving ? "client.redirect.saveTitle" : "client.redirect.title")}
    describedBy={description} onClose={() => finish(false)}>
    <div className="c3-settings-panels lr-redirect">
      <div id={description}>
        <dl className="lr-redirect-route">
          {saving && !first && <div>
            <dt><Glyph name="star" size={18} />{t("client.redirect.from")}</dt>
            <dd><bdi dir="ltr">{entry}</bdi></dd>
          </div>}
          <div>
            <dt><Glyph name="link" size={18} />{t(first ? "client.redirect.from" : "client.redirect.current")}</dt>
            <dd><bdi dir="ltr">{from}</bdi></dd>
          </div>
          <div>
            <dt><Glyph name="globe" size={20} />{t("client.redirect.to")}</dt>
            <dd><bdi dir="ltr">{to}</bdi></dd>
          </div>
        </dl>
        <p>{t(saving ? "client.redirect.save" : "client.redirect.open")}</p>
      </div>
      {first && <label className="lr-redirect-choice">
        <input type="checkbox" checked={remember} aria-labelledby={choice} aria-describedby={hint}
          onChange={event => setRemember(event.target.checked)} />
        <span id={choice}>{t("client.redirect.remember")}</span>
        <span id={hint}>{t("client.redirect.rememberHint", { host: new URL(to).hostname })}</span>
      </label>}
    </div>
    <ChannelSettingsActions>
      <Btn icon="x" quiet size="compact" title="common.cancel" cap="common.cancel" onClick={() => finish(false)} />
      <Btn icon={saving ? "star" : "arrowRight"} tone="primary" size="compact" title={action} cap={action}
        onClick={() => finish(remember ? "remember" : true)} />
    </ChannelSettingsActions>
  </ChannelSettingsDialog>;
}
type BookmarkView = {
  directory(compact: boolean): ReactNode; visited: ReactNode; addDisabled: boolean; add(): void; invitationForm: ReactNode;
  opening?: LauncherOpening;
};
type LauncherPlace = NonNullable<ComponentProps<typeof SiteManagement>["launcher"]>["place"];

/** Only the local launcher owns this directory and explicit main-window requests. */
export function AppSiteBookmarks({ windowNavigation, entryURL, closeOnOpen = false, nativeBookmarkWindow, appSettings, render, onManagementClosed, saved, ...access }: {
  saved: ReturnType<typeof useSiteBookmarks>;
  nativeBookmarkWindow?: boolean;
  windowNavigation: boolean; entryURL(target: string): string; closeOnOpen?: boolean; appSettings?: ReactNode; render?: (view: BookmarkView) => ReactNode;
  onManagementClosed?(): void;
} & Omit<SiteManagementProps, "bookmarks" | "currentOrigin" | "visited" | "onSave" | "onRemove" | "onOpen">) {
  const { t } = useCopy();
  const addressOrigin = useSyncExternalStore(watchEntry, readAddressEntry, () => null);
  const [entry] = useState(() => {
    const hash = new URLSearchParams(location.hash.slice(1));
    const recent = render ? recentEntry(hash.get("recent")) : null;
    const startup = render && !hash.has("site") && recent === null && access.startup !== "owned" && new URLSearchParams(location.search).get("start") === "1"
      ? access.startup : undefined;
    const external = !render ? hash.get("open") : null;
    return { site: hash.get("site"), activeSite: hash.get("site") ?? hash.get("address"), open: external, startup, recent };
  });
  const { bookmarks, loadError } = saved;
  const [address, setAddress] = useState(entry.startup ?? "");
  const [externalOpen, setExternalOpen] = useState(() => entry.open ? siteEntryURL(entry.open)?.href : undefined);
  const [pending, setPending] = useState<URL | "launcher">();
  const [openError, setOpenError] = useSiteEntryError(entry.open && !externalOpen ? invalidSiteAddressMessage(entry.open) : undefined);
  const [openingSite, setOpeningSite] = useState<LauncherOpening>();
  const opening = openingSite !== undefined;
  const [cancelling, setCancelling] = useState(false);
  const openRequest = useRef<AbortController | null>(null);
  const [redirect, setRedirect] = useState<RedirectPrompt>();
  const restoreFocus = useRef<Element | null>(null);
  // The address check disables the trigger before the native dialog opens.
  function confirmRedirectFrom(trigger: Element | null) {
    return (from: string, to: string, entry: string) => new Promise<RedirectChoice>(resolve => {
      setRedirect({ from, to, entry, finish(choice) {
        if (!choice) restoreFocus.current = trigger;
        setRedirect(undefined);
        resolve(choice);
      } });
    });
  }
  const launcherReturn = useRef<HTMLDivElement>(null);
  const invitation = useRef<HTMLFormElement>(null);
  const promptId = useId();
  const originId = useId();
  const externalTitleId = useId();
  const [management, setManagement] = useState<{ origin?: string; adding?: boolean } | undefined>(() => {
    const origin = entry.site;
    return render && origin && siteEntryURL(origin)?.origin === origin ? { origin } : undefined;
  });
  useLayoutEffect(() => {
    if (opening || saved.busy || redirect) return;
    const trigger = restoreFocus.current;
    restoreFocus.current = null;
    if (trigger?.isConnected && trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
  }, [opening, saved.busy, redirect]);
  const busy = saved.busy || access.busy;
  const activeSite = !render && entry.activeSite ? siteEntryURL(entry.activeSite)?.origin : undefined;
  const confirmSwitch = windowNavigation && !!activeSite;
  const returning = pending === "launcher";
  const externalURL = externalOpen ? siteEntryURL(externalOpen) : null;
  const approved = (url: URL) => url.origin === access.localSite || access.sites.includes(url.origin);
  const externalApproved = externalURL && approved(externalURL);
  const destination = pending === "launcher" ? null : pending ?? externalURL;
  const openAction = openError ? "common.retry" : returning ? "client.bookmarks.returnLauncher"
    : destination && !approved(destination) ? "client.bookmarks.allowAndOpen"
    : windowNavigation ? "client.bookmarks.switchConfirm" : "client.connect.openSite";
  const invalidAddress = openError === "client.bookmarks.invalidAddress" || openError === "client.bookmarks.roomCode";
  const inlineOpen = !pending && !externalOpen;
  const retryInvitation = inlineOpen && !!openError && !invalidAddress;
  const cancelInvitation = inlineOpen && opening;
  const draft = inlineOpen && !confirmSwitch ? siteEntryURL(address) : null;
  const grantOrigin = draft && !opening && !approved(draft) ? draft.origin : undefined;
  const invitationAction = retryInvitation ? "common.retry" : grantOrigin ? "client.bookmarks.allowAndOpen" : undefined;
  const showPrompt = inlineOpen && !!(grantOrigin || openError);
  // The keyboard can shrink the viewport after focus. Reveal the action with
  // the field, and the access notice as soon as the address is recognised.
  useEffect(() => {
    const form = invitation.current;
    const view = form?.ownerDocument.defaultView;
    if (!inlineOpen || !form || !view) return;
    const target = (showPrompt && form.ownerDocument.getElementById(promptId)) || form;
    const reveal = () => {
      const active = form.ownerDocument.activeElement;
      if (active?.localName === "input" && form.contains(active)) {
        target.scrollIntoView({ block: "nearest" });
      }
    };
    const observer = new view.ResizeObserver(reveal);
    observer.observe(target);
    form.addEventListener("focusin", reveal);
    view.visualViewport?.addEventListener("resize", reveal);
    return () => {
      observer.disconnect();
      form.removeEventListener("focusin", reveal);
      view.visualViewport?.removeEventListener("resize", reveal);
    };
  }, [inlineOpen, showPrompt, openError, promptId]);
  const collectBookmarks = useEffectEvent(() => debugSample("launcher", "bookmarks-snapshot", () => ({
    loaded: bookmarks !== undefined,
    bookmarkCount: bookmarks?.length,
    readPending: saved.reading(),
    openPending: Boolean(openRequest.current),
    loadError,
    openError,
  })));
  useEffect(() => registerDebugCollector("launcher-bookmarks", collectBookmarks), []);
  useEffect(() => () => {
    openRequest.current?.abort();
    openRequest.current = null;
  }, []);
  useEffect(() => {
    // Back can return to this very page, kept from the moment it was left.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      openRequest.current?.abort();
      openRequest.current = null;
      setOpeningSite(undefined);
      setCancelling(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);
  useEffect(() => {
    const url = new URL(location.href);
    if (entry.startup && url.searchParams.get("start") === "1") {
      url.searchParams.delete("start");
      history.replaceState(history.state, "", url);
      void open(entry.startup, true);
    } else if (render && (entry.site !== null || entry.recent !== null)) {
      url.hash = "";
      url.searchParams.delete("start");
      url.searchParams.delete("enter");
      history.replaceState(history.state, "", url);
    } else if (entry.site || entry.open) {
      history.replaceState(history.state, "", location.pathname + location.search);
    }
  }, [entry]);
  async function change(method: "POST" | "DELETE", body?: Parameters<typeof saved.change>[1], id?: string): Promise<void> {
    if (busy || openRequest.current) throw new Error("save_pending");
    await saved.change(method, body, id, method === "POST" ? confirmRedirectFrom(document.activeElement) : undefined);
  }

  function choose(value: string, listed = false): void {
    if (busy || openRequest.current) return;
    const url = siteEntryURL(value);
    setOpenError(undefined);
    if (!url) { setOpenError(invalidSiteAddressMessage(value)); return; }
    if (!listed) setAddress(completeSiteAddress(value));
    if (confirmSwitch) { setPending(url); return; }
    if (listed) setAddress(value);
    void open(url.href);
  }
  function cancelNavigation(): void {
    redirect?.finish(false);
    if (openingSite?.arriving && window.piikNativeWindow === "integrated") { void returnFromArriving(); return; }
    openRequest.current?.abort();
    openRequest.current = null;
    if (openingSite?.arriving) window.stop();
    setOpeningSite(undefined);
    setPending(undefined);
    setOpenError(undefined);
  }
  /** The App's window is already loading the site, and loading the launcher instead is what stops that. Nothing else
      opens until one of the two is here: a later choice would be lost to the return. */
  async function returnFromArriving(): Promise<void> {
    const request = openRequest.current;
    if (!request || cancelling) return;
    setCancelling(true);
    try { await openLauncherSite(new URL("/app", location.origin).href, request.signal); }
    catch { if (openRequest.current === request) setCancelling(false); }
  }
  function cancelExternalOpen(): void {
    redirect?.finish(false);
    if (openRequest.current) {
      openRequest.current.abort();
      openRequest.current = null;
      setOpeningSite(undefined);
      setOpenError(undefined);
      return;
    }
    setOpenError(undefined);
    setExternalOpen(undefined);
    if (closeOnOpen) window.close();
  }
  async function open(target = returning ? new URL("/app", location.origin).href : pending?.href ?? externalURL?.href, automatic = false): Promise<void> {
    if (!target || busy || openRequest.current) return;
    const controller = openRequest.current = new AbortController();
    const { signal } = controller;
    const site = { name: openingName(target), arriving: false };
    setOpeningSite(site); setOpenError(undefined);
    let replacing = false;
    try {
      replacing = (returning ? await openLauncherSite(target, signal)
        : await openLauncherSite(target, signal, automatic ? undefined : confirmRedirectFrom(document.activeElement), entryURL)) && !closeOnOpen;
      if (signal.aborted) return;
      setPending(undefined);
      setExternalOpen(undefined);
      if (closeOnOpen && windowNavigation) window.close();
    } catch (error) {
      if (signal.aborted || error instanceof DOMException && error.name === "AbortError") return;
      const reason = error instanceof Error && error.message;
      if (returning) setOpenError("client.bookmarks.returnFailed");
      else setOpenError(siteEntryError(reason, siteEntryURL(target)) ?? "client.bookmarks.openFailed");
    }
    finally {
      if (openRequest.current === controller) {
        // The launcher stays on screen until the site's own page arrives, so it keeps saying what it waits for.
        if (!replacing) openRequest.current = null;
        setOpeningSite(replacing ? { ...site, arriving: true } : undefined);
      }
    }
  }
  function openingName(target: string): string {
    const url = siteEntryURL(target);
    if (!url || url.origin === access.localSite) return t("client.sites.localChannel");
    return bookmarks?.find(site => site.origin === url.origin)?.name || url.host;
  }
  // A return from the App carries one origin. A visit gives no permission and never saves an invitation.
  const recent = entry.recent && siteEntryURL(entry.recent)?.origin === entry.recent && entry.recent !== location.origin
    ? entry.recent : undefined;
  // The App keeps every address it was allowed to open. A temporary one leads nowhere once its channel restarts, so
  // only the channel in use or just left stays in reach under one.
  const inUse = activeSite ?? recent;
  // A channel saved while this page is open keeps its place among the visits: no other star slides under the pointer.
  const [starred, setStarred] = useState<readonly string[]>([]);
  const visited = [...new Set([...(inUse ? [inUse] : []), ...access.sites.filter(site => !isQuickTunnelAddress(siteEntryURL(site)))])]
    .filter(site => site !== access.localSite && !access.ownedSites.includes(site)
      && (starred.includes(site) || !bookmarks?.some(entry => entry.origin === site)));
  const manage = (origin: string) => setManagement({ origin });
  const closeManagement = () => { setManagement(undefined); onManagementClosed?.(); };
  const add = () => setManagement({ adding: true });
  // With the launcher around it, one channel's management is its own dialog; the directory stays in the sidebar.
  const directory = (place?: LauncherPlace) => bookmarks && <SiteManagement {...access} busy={busy || opening} bookmarks={bookmarks}
    visited={place === "visited" || !render ? visited : undefined}
    initialOrigin={place ? undefined : management?.origin} adding={!place && management?.adding}
    launcher={place && { place, manage, managing: management?.origin }} onDone={render && !place ? closeManagement : undefined}
    addressEntry={!render && addressOrigin ? { origin: addressOrigin, back: () => { location.hash = ""; },
      returnFocus: () => launcherReturn.current?.querySelector("button") ?? null } : undefined}
    currentOrigin={activeSite} grantsOnOpen={!confirmSwitch}
    onSave={draft => { setStarred(sites => [...sites, draft.origin]); return change("POST", draft); }} onRemove={id => change("DELETE", undefined, id)} onOpen={origin => choose(origin, true)} />;
  const editor = (place?: LauncherPlace) => <>
    {place !== "rail" && loadError && <div className="lr-site-empty is-slot is-failed">
      <span className="lr-site-row-symbol" aria-hidden="true"><Glyph name="alert" size={16} /></span>
      <div>
        <p className="c3-settings-error" role="alert">{t("client.bookmarks.loadFailed")}</p>
        <Btn icon="refresh" quiet size="dense" title="common.retry" cap="common.retry" onClick={saved.refresh} />
      </div>
    </div>}
    {bookmarks ? directory(place) : place !== "rail" && !loadError && <p role="status">{t("common.loading")}</p>}
  </>;
  const invitationForm = <>
    <form ref={invitation} className="lr-site-bookmark-open" onSubmit={event => { event.preventDefault(); choose(address); }}>
      <label><span>{t("client.bookmarks.openInvitation")}</span>
        <span className="lr-input"><Glyph name="link" size={18} /><input inputMode="url" required dir="ltr" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy || opening}
          aria-label={t("client.bookmarks.invitationAddress")} placeholder={t("client.bookmarks.addressPlaceholder")} value={address} aria-invalid={inlineOpen && invalidAddress} aria-describedby={showPrompt ? promptId : undefined}
          onBlur={() => setAddress(completeSiteAddress)}
          onChange={event => { setAddress(event.target.value); setOpenError(undefined); }} /></span></label>
      {cancelInvitation ? <Btn icon="x" size="compact" title="common.cancel" cap="common.cancel" busy={cancelling} disabled={cancelling} onClick={event => { event?.preventDefault(); cancelNavigation(); }} />
        : <Btn icon={retryInvitation ? "refresh" : "arrowRight"} type="submit" size="compact"
          title={invitationAction ?? "client.connect.openSite"} cap={invitationAction ?? "client.bookmarks.open"}
          disabled={busy || opening} />}
    </form>
    {grantOrigin && <p id={openError ? undefined : promptId} className="lr-site-bookmark-target">
      {t("client.bookmarks.openAccessHint", { origin: grantOrigin })}
    </p>}
    {inlineOpen && opening && !render && <p role="status">{t("channel.siteEntry.checkingSite")}</p>}
    {inlineOpen && openError && <p id={promptId} className="c3-settings-error" role="alert">{t(openError)}</p>}
  </>;
  return <>
    {render ? render({ addDisabled: busy || opening || !bookmarks, add, directory: compact => editor(compact ? "rail" : "sidebar"), visited: visited.length > 0 && directory("visited"), invitationForm, opening: openingSite })
      : externalURL ? <section className="lr-client-approval" aria-labelledby={externalTitleId}>
        <header className="lr-client-approval-heading">
          <BrandMark size={48} motion="once" />
          <h1 id={externalTitleId}>{t(windowNavigation ? "client.bookmarks.switchTitle" : "client.connect.openSite")}</h1>
        </header>
        <div className="lr-client-approval-origin">
          <Glyph name="globe" size={20} />
          <strong id={originId} dir="ltr">{externalURL.origin}</strong>
          {externalApproved && <Glyph name="check" size={20} className="lr-client-approval-check" />}
        </div>
        <div className="lr-client-approval-body" tabIndex={0}>
          {opening ? <p role="status">{t("channel.siteEntry.checkingSite")}</p> : <>
            {windowNavigation && <p id={promptId}>{t("client.bookmarks.appSwitchHint")}</p>}
            {!externalApproved && <p>{t("client.sites.appHint")}</p>}
          </>}
          {openError && <p className="c3-settings-error" role="alert">{t(openError)}</p>}
        </div>
        <div className="lr-client-approval-actions">
          <Btn icon="x" quiet title="common.cancel" cap="common.cancel" onClick={cancelExternalOpen} />
          <Btn icon={openError ? "refresh" : "arrowRight"} tone="primary" title={openAction}
            cap={openAction} busy={opening} disabled={busy || opening} onClick={() => void open()} />
        </div>
      </section>
      : <section className="c3-settings-dialog lr-site-bookmark-manager" data-app-shell aria-labelledby="site-bookmarks-title">
        <header className="c3-settings-dialog-heading"><h2 id="site-bookmarks-title">{t("client.sites.title")}</h2></header>
        <div className="lr-site-bookmark-body">
          {nativeBookmarkWindow && confirmSwitch && !addressOrigin && <div ref={launcherReturn} className="lr-site-launcher-return">
            <Btn icon="arrowLeft" size="compact" title="client.bookmarks.returnLauncher" cap="client.bookmarks.returnLauncher"
              disabled={busy || opening} onClick={() => { setOpenError(undefined); setPending("launcher"); }} />
          </div>}
          {editor()}{!addressOrigin && <div className="c3-settings-panels lr-site-bookmark-entry">{invitationForm}</div>}
        </div>
        {!addressOrigin && appSettings}
      </section>}
    {render && management && <Fragment key={management.origin}>{bookmarks ? directory() :
      <ChannelSettingsDialog sheet dismissOnBackdrop title={t("client.sites.manage")} onClose={closeManagement}>
        <div className="c3-settings-panels">{editor()}</div>
      </ChannelSettingsDialog>}</Fragment>}
    {pending && <ChannelSettingsDialog compact alert describedBy={!opening ? `${originId} ${promptId}` : originId}
      title={t(returning ? "client.bookmarks.returnLauncher" : "client.bookmarks.switchTitle")} onClose={cancelNavigation}>
      <div className="c3-settings-panels lr-site-bookmark-form"><strong id={originId} className="lr-site-bookmark-target" dir="ltr">{returning ? activeSite : pending.origin}</strong>
        {opening ? <p role="status">{t(returning ? "common.loading" : "channel.siteEntry.checkingSite")}</p> : <div id={promptId}>
          <p>{t("client.bookmarks.appSwitchHint")}</p>
          {!returning && <p>{t(approved(pending) ? "client.sites.allowed" : "client.sites.appHint")}</p>}
        </div>}
        {openError && <p className="c3-settings-error" role="alert">{t(openError)}</p>}
      </div>
      <ChannelSettingsActions>
        <Btn icon="x" size="compact" quiet title="common.cancel" cap="common.cancel" onClick={cancelNavigation} />
        <Btn icon={openError ? "refresh" : "arrowRight"} size="compact" tone="primary" title={openAction}
          cap={openAction} busy={opening} disabled={busy || opening} onClick={() => void open()} />
      </ChannelSettingsActions>
    </ChannelSettingsDialog>}
    {redirect && <RedirectDialog key={redirect.to} {...redirect} saving={saved.busy} />}
  </>;
}
