import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { z } from "zod";
import { BrandMark } from "../components/living/BrandMark";
import { SiteManagement, type BookmarkDraft, type SiteManagementProps } from "../components/living/SiteManagement";
import { Btn } from "../components/living/primitives";
import { ChannelSettingsActions, ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { Glyph } from "../ui/icons";
import { recentEntry } from "../lib/app-launch";
import { useCopy, type CopyKey } from "../ui/copy";
import { completeSiteAddress, invalidSiteAddressMessage, openLauncherSite, REDIRECTS_ENABLED, requestLauncherSite, siteEntryError, siteEntryURL, type RedirectChoice } from "../lib/site-address";
import { debugSample, registerDebugCollector } from "../lib/debug";
import "../components/living/site-bookmarks.css";

const bookmarksSchema = z.object({ bookmarks: z.array(z.object({ id: z.string(), origin: z.string().url(), name: z.string() })) });

/** The App's bookmarks, each naming the site it opens. */
export async function readBookmarks(signal: AbortSignal): Promise<z.infer<typeof bookmarksSchema>["bookmarks"]> {
  const response = await fetch("/api/app-launcher/bookmarks", { cache: "no-store", signal });
  if (!response.ok) throw new Error();
  return bookmarksSchema.parse(await response.json()).bookmarks;
}

function watchEntry(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}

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
const readAddressEntry = () => new URLSearchParams(location.hash.slice(1)).get("address");

type BookmarkView = {
  directory(compact: boolean): ReactNode; addDisabled: boolean; add(): void; invitationForm: ReactNode;
};

/** Only the local launcher owns this directory and explicit main-window requests. */
export function AppSiteBookmarks({ windowNavigation, entryURL, closeOnOpen = false, nativeBookmarkWindow, appSettings, render, ...access }: {
  nativeBookmarkWindow?: boolean;
  windowNavigation: boolean; entryURL(target: string): string; closeOnOpen?: boolean; appSettings?: ReactNode; render?: (view: BookmarkView) => ReactNode;
} & Omit<SiteManagementProps, "bookmarks" | "currentOrigin" | "onSave" | "onRemove" | "onOpen">) {
  const { t } = useCopy();
  const addressOrigin = useSyncExternalStore(watchEntry, readAddressEntry, () => null);
  const [entry] = useState(() => {
    const hash = new URLSearchParams(location.hash.slice(1));
    const recent = render ? recentEntry(hash.get("recent")) : null;
    const startup = render && !hash.has("site") && recent === null && !access.ownedStartup && new URLSearchParams(location.search).get("start") === "1"
      ? access.startupSite : undefined;
    const external = !render ? hash.get("open") : null;
    return { site: hash.get("site"), activeSite: hash.get("site") ?? hash.get("address"), open: external, startup, recent };
  });
  const [bookmarks, setBookmarks] = useState<z.infer<typeof bookmarksSchema>["bookmarks"]>();
  const [loadError, setLoadError] = useState(false);
  const bookmarkRead = useRef<AbortController | null>(null);
  const [address, setAddress] = useState(entry.startup ?? "");
  const [externalOpen, setExternalOpen] = useState(() => entry.open ? siteEntryURL(entry.open)?.href : undefined);
  const [pending, setPending] = useState<URL | "launcher">();
  const [openError, setOpenError] = useState<CopyKey | undefined>(entry.open && !externalOpen ? invalidSiteAddressMessage(entry.open) : undefined);
  useEffect(() => {
    if (openError !== "client.redirect.disabled") return;
    const clear = () => setOpenError(undefined);
    window.addEventListener(REDIRECTS_ENABLED, clear);
    return () => window.removeEventListener(REDIRECTS_ENABLED, clear);
  }, [openError]);
  const [opening, setOpening] = useState(false);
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
  const promptId = useId();
  const originId = useId();
  const externalTitleId = useId();
  const [management, setManagement] = useState<{ origin?: string; adding?: boolean } | undefined>(() => {
    const origin = entry.site;
    return render && origin && siteEntryURL(origin)?.origin === origin ? { origin } : undefined;
  });
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  useLayoutEffect(() => {
    if (opening || bookmarkBusy || redirect) return;
    const trigger = restoreFocus.current;
    restoreFocus.current = null;
    if (trigger?.isConnected && trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
  }, [opening, bookmarkBusy, redirect]);
  const busy = bookmarkBusy || access.busy;
  const activeSite = !render && entry.activeSite ? siteEntryURL(entry.activeSite)?.origin : undefined;
  const confirmSwitch = windowNavigation && !!activeSite;
  const returning = pending === "launcher";
  const externalURL = externalOpen ? siteEntryURL(externalOpen) : null;
  const approved = (url: URL) => url.origin === access.localSite || access.sites.includes(url.origin);
  const externalApproved = externalURL && approved(externalURL);
  const openAction = openError ? "common.retry" : returning ? "client.bookmarks.returnLauncher"
    : windowNavigation ? "client.bookmarks.switchConfirm" : "client.connect.openSite";
  const invalidAddress = openError === "client.bookmarks.invalidAddress" || openError === "client.bookmarks.roomCode";
  const inlineOpen = !pending && !externalOpen;
  const retryInvitation = inlineOpen && !!openError && !invalidAddress;
  const cancelInvitation = inlineOpen && opening;
  const collectBookmarks = useEffectEvent(() => debugSample("launcher", "bookmarks-snapshot", () => ({
    loaded: bookmarks !== undefined,
    bookmarkCount: bookmarks?.length,
    readPending: Boolean(bookmarkRead.current && !bookmarkRead.current.signal.aborted),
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
  const refreshBookmarks = useCallback(() => {
    bookmarkRead.current?.abort();
    const abort = new AbortController();
    bookmarkRead.current = abort;
    void readBookmarks(abort.signal)
      .then(result => {
        if (abort.signal.aborted) return;
        setBookmarks(result);
        setLoadError(false);
      })
      .catch(() => { if (!abort.signal.aborted) setLoadError(true); })
      .finally(() => { if (bookmarkRead.current === abort) bookmarkRead.current = null; });
  }, []);
  useEffect(() => {
    refreshBookmarks();
    window.addEventListener("focus", refreshBookmarks);
    return () => {
      window.removeEventListener("focus", refreshBookmarks);
      bookmarkRead.current?.abort();
    };
  }, [refreshBookmarks]);
  async function change(edit: BookmarkDraft | string): Promise<void> {
    if (busy || openRequest.current) throw new Error("save_pending");
    setBookmarkBusy(true);
    try {
      const response = typeof edit === "string"
        ? await fetch(`/api/app-launcher/bookmarks/${encodeURIComponent(edit)}`, { method: "DELETE", headers: { "Content-Type": "application/json" } })
        : (await requestLauncherSite("bookmarks", edit.origin, origin => ({ ...edit, origin }), confirmRedirectFrom(document.activeElement))).response;
      if (typeof edit !== "string" && response.status === 409) throw new Error("bookmark_exists");
      if (!response.ok) throw new Error((await response.json()).detail);
      const result = bookmarksSchema.parse(await response.json());
      bookmarkRead.current?.abort();
      setBookmarks(result.bookmarks);
      setLoadError(false);
    } finally { setBookmarkBusy(false); }
  }

  function choose(value: string, saved = false): void {
    if (busy || openRequest.current) return;
    const url = siteEntryURL(value);
    setOpenError(undefined);
    if (!url) { setOpenError(invalidSiteAddressMessage(value)); return; }
    if (!saved) setAddress(completeSiteAddress(value));
    if (confirmSwitch) { setPending(url); return; }
    if (saved) setAddress(value);
    void open(url.href);
  }
  function cancelNavigation(): void {
    openRequest.current?.abort();
    openRequest.current = null;
    setOpening(false);
    setPending(undefined);
    setOpenError(undefined);
  }
  function cancelExternalOpen(): void {
    if (openRequest.current) {
      openRequest.current.abort();
      openRequest.current = null;
      setOpening(false);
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
    setOpening(true); setOpenError(undefined);
    try {
      if (returning) await openLauncherSite(target, signal);
      else await openLauncherSite(target, signal, automatic ? undefined : confirmRedirectFrom(document.activeElement), entryURL);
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
        openRequest.current = null;
        setOpening(false);
      }
    }
  }
  // A return from the App carries one origin. A visit gives no permission and never saves an invitation.
  const recent = entry.recent && siteEntryURL(entry.recent)?.origin === entry.recent
    && entry.recent !== location.origin && entry.recent !== access.localSite && !access.ownedSites.includes(entry.recent)
    ? entry.recent : undefined;
  const manage = (origin: string) => setManagement({ origin });
  const add = () => setManagement({ adding: true });
  // With the launcher around it, one channel's management is its own dialog; the directory stays in the sidebar.
  const directory = (compact?: boolean) => bookmarks && <SiteManagement {...access} busy={busy || opening} bookmarks={bookmarks}
    initialOrigin={compact === undefined ? management?.origin : undefined} adding={compact === undefined && management?.adding}
    sidebar={compact === undefined ? undefined : { compact, manage, managing: management?.origin }} onDone={render && compact === undefined ? () => setManagement(undefined) : undefined}
    addressEntry={!render && addressOrigin ? { origin: addressOrigin, back: () => { location.hash = ""; },
      returnFocus: () => launcherReturn.current?.querySelector("button") ?? null } : undefined}
    currentOrigin={activeSite} recentOrigin={recent}
    onSave={change} onRemove={change} onOpen={origin => choose(origin, true)} />;
  const editor = (compact?: boolean) => <>
    {!compact && loadError && <div className="lr-site-empty is-slot is-failed">
      <span className="lr-site-row-symbol" aria-hidden="true"><Glyph name="alert" size={16} /></span>
      <div>
        <p role="alert">{t("client.bookmarks.loadFailed")}</p>
        <Btn icon="refresh" quiet size="dense" title="common.retry" cap="common.retry" onClick={refreshBookmarks} />
      </div>
    </div>}
    {bookmarks ? directory(compact) : !compact && !loadError && <p role="status">{t("common.loading")}</p>}
  </>;
  const invitationForm = <>
    <form className="lr-site-bookmark-open" onSubmit={event => { event.preventDefault(); choose(address); }}>
      <label><span>{t("client.bookmarks.openInvitation")}</span>
        <span className="lr-input"><Glyph name="link" size={18} /><input inputMode="url" required dir="ltr" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy || opening}
          aria-label={t("client.bookmarks.invitationAddress")} placeholder="friends.example" value={address} aria-invalid={inlineOpen && invalidAddress} aria-describedby={inlineOpen && openError ? promptId : undefined}
          onBlur={() => setAddress(completeSiteAddress)}
          onChange={event => { setAddress(event.target.value); setOpenError(undefined); }} /></span></label>
      {cancelInvitation ? <Btn icon="x" size="compact" title="common.cancel" cap="common.cancel" onClick={event => { event?.preventDefault(); cancelNavigation(); }} />
        : <Btn icon={retryInvitation ? "refresh" : "arrowRight"} type="submit" size="compact"
          title={retryInvitation ? "common.retry" : "client.connect.openSite"} cap={retryInvitation ? "common.retry" : "client.bookmarks.open"}
          disabled={busy || opening} />}
    </form>
    {inlineOpen && opening && <p role="status">{t("channel.siteEntry.checkingSite")}</p>}
    {inlineOpen && openError && <p id={promptId} role="alert">{t(openError)}</p>}
  </>;
  return <>
    {render ? render({ addDisabled: busy || opening || !bookmarks, add, directory: editor, invitationForm })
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
            {windowNavigation && <p id={promptId}>{t("client.bookmarks.switchHint")}</p>}
            {!externalApproved && <p>{t("client.sites.appHint")}</p>}
          </>}
          {openError && <p role="alert">{t(openError)}</p>}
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
    {render && management && (bookmarks ? directory() :
      <ChannelSettingsDialog sheet dismissOnBackdrop title={t("client.sites.manage")} onClose={() => setManagement(undefined)}>
        <div className="c3-settings-panels">{editor()}</div>
      </ChannelSettingsDialog>)}
    {redirect && <RedirectDialog key={redirect.to} {...redirect} saving={bookmarkBusy} />}
    {pending && <ChannelSettingsDialog compact alert describedBy={!opening ? `${originId} ${promptId}` : originId}
      title={t(returning ? "client.bookmarks.returnLauncher" : "client.bookmarks.switchTitle")} onClose={cancelNavigation}>
      <div className="c3-settings-panels lr-site-bookmark-form"><strong id={originId} className="lr-site-bookmark-target" dir="ltr">{returning ? activeSite : pending.origin}</strong>
        {opening ? <p role="status">{t(returning ? "common.loading" : "channel.siteEntry.checkingSite")}</p> : <div id={promptId}>
          <p>{t("client.bookmarks.switchHint")}</p>
          {!returning && <p>{t(approved(pending) ? "client.sites.allowed" : "client.sites.appHint")}</p>}
        </div>}
        {openError && <p role="alert">{t(openError)}</p>}
      </div>
      <ChannelSettingsActions>
        <Btn icon="x" size="compact" quiet title="common.cancel" cap="common.cancel" onClick={cancelNavigation} />
        <Btn icon={openError ? "refresh" : "arrowRight"} size="compact" tone="primary" title={openAction}
          cap={openAction} busy={opening} disabled={busy || opening} onClick={() => void open()} />
      </ChannelSettingsActions>
    </ChannelSettingsDialog>}
  </>;
}
