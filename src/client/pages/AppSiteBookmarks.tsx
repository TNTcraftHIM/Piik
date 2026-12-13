import { CertificateFingerprint, fingerprintBytes } from "../components/living/CertificateFingerprint";
import { useCallback, useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { z } from "zod";
import { BrandMark } from "../components/living/BrandMark";
import { SiteManagement, type SiteManagementProps } from "../components/living/SiteManagement";
import type { SiteBookmark } from "../lib/site-address";
import { Btn, DisclosureSummary } from "../components/living/primitives";
import { ChannelSettingsActions, ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { Glyph } from "../ui/icons";
import { useCopy, type CopyKey } from "../ui/copy";
import { completeSiteAddress, openLauncherSite, SiteCertificateRequired, siteEntryError, siteEntryURL, siteResponseError } from "../lib/site-address";
import { launcherPost } from "../lib/launcher-request";
import { debugSample, registerDebugCollector } from "../lib/debug";
import "../components/living/site-bookmarks.css";

const bookmarksSchema = z.object({ bookmarks: z.array(z.object({ id: z.string(), origin: z.string().url(), name: z.string() })) });

function watchEntry(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}
const readAddressEntry = () => new URLSearchParams(location.hash.slice(1)).get("address");

type BookmarkView = {
  bookmarks?: SiteBookmark[]; loadError: boolean; opening: boolean; retry(): void;
  open(site: SiteBookmark): void; manage(origin?: string): void; add(): void; invitationForm: ReactNode;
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
    const startup = render && !access.ownedStartup && new URLSearchParams(location.search).get("start") === "1"
      ? access.startupSite : undefined;
    const external = !render ? hash.get("open") : null;
    return { site: hash.get("site"), activeSite: hash.get("site") ?? hash.get("address"), open: external, startup };
  });
  const [bookmarks, setBookmarks] = useState<z.infer<typeof bookmarksSchema>["bookmarks"]>();
  const [loadError, setLoadError] = useState(false);
  const bookmarkRead = useRef<AbortController | null>(null);
  const [address, setAddress] = useState(entry.startup ?? "");
  const [externalOpen, setExternalOpen] = useState(() => entry.open ? siteEntryURL(entry.open)?.href : undefined);
  const [pending, setPending] = useState<URL | "launcher">();
  const [openError, setOpenError] = useState<CopyKey>();
  const [opening, setOpening] = useState(false);
  const openRequest = useRef<AbortController | null>(null);
  const launcherReturn = useRef<HTMLDivElement>(null);
  const promptId = useId();
  const originId = useId();
  const externalTitleId = useId();
  const [certificatePrompt, setCertificatePrompt] = useState<{ details: SiteCertificateRequired; decide(trust: boolean): void }>();
  const [management, setManagement] = useState<{ origin?: string; adding?: boolean }>();
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const busy = bookmarkBusy || access.busy;
  const activeSite = !render && entry.activeSite ? siteEntryURL(entry.activeSite)?.origin : undefined;
  const confirmSwitch = windowNavigation && !!activeSite;
  const canReturn = nativeBookmarkWindow && confirmSwitch && activeSite !== access.localSite && !access.ownedSites.includes(activeSite);
  const returning = pending === "launcher";
  const externalURL = externalOpen ? siteEntryURL(externalOpen) : null;
  const externalApproved = Boolean(externalURL && (externalURL.origin === access.localSite || access.sites.includes(externalURL.origin)));
  const openAction = openError ? "common.retry" : returning ? "client.bookmarks.returnLauncher"
    : windowNavigation ? "client.bookmarks.switchConfirm" : "client.connect.openSite";
  const invalidAddress = openError === "client.bookmarks.invalidAddress";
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
      void open(entry.startup);
    } else if (entry.site || entry.open) {
      history.replaceState(history.state, "", location.pathname + location.search);
    }
  }, [entry]);
  const refreshBookmarks = useCallback(() => {
    bookmarkRead.current?.abort();
    const abort = new AbortController();
    bookmarkRead.current = abort;
    void fetch("/api/app-launcher/bookmarks", { cache: "no-store", signal: abort.signal })
      .then(async response => { if (!response.ok) throw new Error(); return bookmarksSchema.parse(await response.json()); })
      .then(result => {
        if (abort.signal.aborted) return;
        setBookmarks(result.bookmarks);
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
  async function withCertificateConfirmation<T,>(action: (certificate?: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let certificate: string | undefined;
    for (;;) {
      try { return await action(certificate); }
      catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof SiteCertificateRequired)) throw error;
        const proceed = await new Promise<boolean>(resolve => {
          const cancel = () => decide(false);
          const decide = (trust: boolean) => {
            signal?.removeEventListener("abort", cancel);
            resolve(trust);
          };
          signal?.addEventListener("abort", cancel, { once: true });
          setCertificatePrompt({ details: error, decide });
        });
        if (!proceed) throw new Error("site_certificate_cancelled");
        certificate = error.fingerprint;
      }
    }
  }
  function decideCertificate(trust: boolean) {
    certificatePrompt?.decide(trust);
    setCertificatePrompt(undefined);
  }
  async function change(method: "POST" | "DELETE", body?: { id?: string; origin: string; name: string }, id?: string): Promise<void> {
    if (busy || openRequest.current) throw new Error("save_pending");
    setBookmarkBusy(true);
    try {
      const response = method === "POST"
        ? await withCertificateConfirmation(async certificate => {
          const response = await launcherPost("bookmarks", { ...body, certificate });
          if (!response.ok) throw response.status === 409 ? new Error("bookmark_exists") : siteResponseError(await response.json());
          return response;
        })
        : await fetch(`/api/app-launcher/bookmarks${id ? `/${encodeURIComponent(id)}` : ""}`, {
          method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
        });
      if (!response.ok) throw siteResponseError(await response.json());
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
    if (!url) { setOpenError("client.bookmarks.invalidAddress"); return; }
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
  async function open(target = returning ? new URL("/app", location.origin).href : pending?.href ?? externalOpen): Promise<void> {
    if (!target || busy || openRequest.current) return;
    const controller = openRequest.current = new AbortController();
    const { signal } = controller;
    setOpening(true); setOpenError(undefined);
    try {
      if (returning) await openLauncherSite(target, undefined, signal);
      else await withCertificateConfirmation(certificate => openLauncherSite(entryURL(target), certificate, signal), signal);
      if (signal.aborted) return;
      setPending(undefined);
      setExternalOpen(undefined);
      if (closeOnOpen && windowNavigation) window.close();
    } catch (error) {
      if (signal.aborted) return;
      const reason = error instanceof Error && error.message;
      if (returning) setOpenError("client.bookmarks.returnFailed");
      else if (reason === "site_certificate_cancelled") cancelNavigation();
      else setOpenError(siteEntryError(reason, siteEntryURL(target)) ?? "client.bookmarks.openFailed");
    }
    finally {
      if (openRequest.current === controller) {
        openRequest.current = null;
        setOpening(false);
      }
    }
  }
  const editor = <>
    {loadError && <div><p role="alert">{t("client.bookmarks.loadFailed")}</p><Btn icon="refresh" title="common.retry" cap="common.retry" onClick={refreshBookmarks} /></div>}
    {bookmarks ? <SiteManagement {...access} busy={busy || opening} bookmarks={bookmarks} initialOrigin={management?.origin} adding={management?.adding}
      addressEntry={!render && addressOrigin ? { origin: addressOrigin, back: () => { location.hash = ""; },
        returnFocus: () => launcherReturn.current?.querySelector("button") ?? null } : undefined}
      currentOrigin={activeSite}
      onSave={draft => change("POST", draft)} onRemove={id => change("DELETE", undefined, id)} onOpen={origin => choose(origin, true)} />
      : !loadError && <p role="status">{t("common.loading")}</p>}
  </>;
  const invitationForm = <>
    <form className="lr-site-bookmark-open" onSubmit={event => { event.preventDefault(); choose(address); }}>
      <label><span>{t("client.bookmarks.openInvitation")}</span>
        <span className="lr-input"><Glyph name="link" size={18} /><input inputMode="url" required dir="ltr" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy || opening}
          aria-label={t("client.bookmarks.invitationAddress")} placeholder="https://friends.example" value={address} aria-invalid={inlineOpen && invalidAddress} aria-describedby={inlineOpen && openError ? promptId : undefined}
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
    {render ? render({ bookmarks, loadError, opening, retry: refreshBookmarks,
      open: site => choose(site.origin, true), add: () => setManagement({ adding: true }), manage: origin => setManagement({ origin }), invitationForm })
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
            cap={openAction} busy={opening} disabled={busy || opening} onClick={() => void open(externalOpen)} />
        </div>
      </section>
      : <section className="c3-settings-dialog lr-site-bookmark-manager" data-app-shell aria-labelledby="site-bookmarks-title">
        <header className="c3-settings-dialog-heading"><h2 id="site-bookmarks-title">{t("client.sites.title")}</h2></header>
        <div className="lr-site-bookmark-body">
          {canReturn && !addressOrigin && <div ref={launcherReturn} className="lr-site-launcher-return">
            <Btn icon="arrowLeft" size="compact" title="client.bookmarks.returnLauncher" cap="client.bookmarks.returnLauncher"
              disabled={busy || opening} onClick={() => { setOpenError(undefined); setPending("launcher"); }} />
          </div>}
          {editor}{!addressOrigin && <div className="c3-settings-panels lr-site-bookmark-entry">{invitationForm}</div>}
        </div>
        {!addressOrigin && appSettings}
      </section>}
    {render && management && <ChannelSettingsDialog title={t("client.sites.title")} closeDisabled={busy} onClose={() => setManagement(undefined)}>{editor}</ChannelSettingsDialog>}
    {pending && !certificatePrompt && <ChannelSettingsDialog compact alert describedBy={!opening ? `${originId} ${promptId}` : originId}
      title={t(returning ? "client.bookmarks.returnLauncher" : "client.bookmarks.switchTitle")} onClose={cancelNavigation}>
      <div className="c3-settings-panels lr-site-bookmark-form"><strong id={originId} className="lr-site-bookmark-target" dir="ltr">{returning ? activeSite : pending.origin}</strong>
        {opening ? <p role="status">{t(returning ? "common.loading" : "channel.siteEntry.checkingSite")}</p> : <p id={promptId}>{t("client.bookmarks.switchHint")}</p>}
        {openError && <p role="alert">{t(openError)}</p>}
      </div>
      <ChannelSettingsActions>
        <Btn icon="x" size="compact" quiet title="common.cancel" cap="common.cancel" onClick={cancelNavigation} />
        <Btn icon={openError ? "refresh" : "arrowRight"} size="compact" tone="primary" title={openAction}
          cap={openAction} busy={opening} disabled={busy || opening} onClick={() => void open()} />
      </ChannelSettingsActions>
    </ChannelSettingsDialog>}
    {certificatePrompt && <ChannelSettingsDialog compact alert describedBy={`${originId} ${promptId}`} title={t("client.bookmarks.certificateTitle")} onClose={() => decideCertificate(false)}>
      <div className="c3-settings-panels lr-site-bookmark-form">
        <strong id={originId} className="lr-site-bookmark-target" dir="ltr">{certificatePrompt.details.origin}</strong>
        <p id={promptId}>{t("client.bookmarks.certificateHint")}</p>
        <details>
          <DisclosureSummary>{t("client.bookmarks.certificateFingerprint")}</DisclosureSummary>
          <CertificateFingerprint bytes={fingerprintBytes(certificatePrompt.details.fingerprint)} />
        </details>
      </div>
      <ChannelSettingsActions>
        <Btn icon="x" size="compact" quiet title="common.cancel" cap="common.cancel" onClick={() => decideCertificate(false)} />
        <Btn icon="check" size="compact" tone="primary" title="client.bookmarks.certificateTrust"
          cap="client.bookmarks.certificateTrust" onClick={() => decideCertificate(true)} />
      </ChannelSettingsActions>
    </ChannelSettingsDialog>}
  </>;
}
