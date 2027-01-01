import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { ChannelInlineConfirm } from "../channel/components/ChannelInlineConfirm";
import { ProfileSettingsRow } from "../channel/components/ChannelProfileEditor";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import "../channel/components/channel-personal-settings.css";
import { AppearanceSettings } from "../components/living/AppearanceSettings";
import { Btn, SwitchItem } from "../components/living/primitives";
import { refreshRedirects, watchLauncherFocus, type RedirectChange, type RedirectSettings } from "../lib/launcher-redirects";
import { participantColor } from "../components/living/participant-color";
import { siteAddress } from "../components/living/SiteRow";
import type { SiteBookmark } from "../lib/site-address";
import { useCopy } from "../ui/copy";
import controls from "../ui/window-controls.json";
import "./app-quit-settings.css";

export const quitChoiceSchema = z.enum(["ask", "background", "quit"]);
export type QuitChoice = z.infer<typeof quitChoiceSchema>;

export function AppQuitSettings({ onClose, profile, onEditProfile, startup, quit, access, bookmarks }: {
  onClose(): void;
  profile: { name: string; avatar: string | null }; onEditProfile(): void;
  startup: {
    value: string; canStartOwned: boolean; sites: readonly string[]; busy: boolean;
    error?: string; onChange(value: string): void;
  };
  /** Absent where the App has no such setting. A choice this page does not know has no value. */
  quit?: { value?: QuitChoice; background: boolean; busy: boolean; error?: string; onChange(value: QuitChoice): void };
  /** Every address that may use the App, whether or not its channel is saved. */
  access: { sites: readonly string[]; busy: boolean; error?: string; onRevoke(site: string): void };
  /** A site is listed under the name its bookmark gives it; one without a bookmark shows its address. */
  bookmarks?: readonly SiteBookmark[];
}) {
  const { lang, t } = useCopy();
  const [redirectSaving, setRedirectSaving] = useState(false);
  const [redirects, setRedirects] = useState<RedirectSettings>();
  const [redirectError, setRedirectError] = useState(false);
  const redirectRead = useRef<AbortController | null>(null);
  const redirectSection = useRef<HTMLElement>(null);
  const focusRule = useRef<number | null>(null);
  async function updateRedirects(change?: RedirectChange) {
    redirectRead.current?.abort();
    const read = redirectRead.current = new AbortController();
    if (change) setRedirectSaving(true);
    setRedirectError(false);
    try {
      const next = await refreshRedirects(read.signal, change);
      if (read.signal.aborted) return;
      setRedirects(next);
      if (change) setRedirectError("enabled" in change ? next.enabled !== change.enabled : next.hosts[change.entry] === change.host);
    } catch {
      if (read.signal.aborted) return;
      setRedirects(undefined);
      setRedirectError(true);
    } finally {
      if (change) setRedirectSaving(false);
    }
  }
  const onFocus = useEffectEvent(() => { if (!redirectSaving) void updateRedirects(); });
  useEffect(() => {
    onFocus();
    const unwatch = watchLauncherFocus(() => onFocus());
    return () => {
      unwatch();
      redirectRead.current?.abort();
    };
  }, []);
  useLayoutEffect(() => {
    const section = redirectSection.current;
    const index = focusRule.current;
    if (!section || redirectSaving || index === null) return;
    focusRule.current = null;
    const buttons = section.querySelectorAll<HTMLButtonElement>(".lr-redirect-rules button");
    (buttons[index] ?? buttons[index - 1] ?? section.querySelector("button"))?.focus();
  }, [redirectSaving, redirects]);
  // A list that disables itself while it saves drops the keyboard after one arrow press. It stays enabled and takes the
  // next choice once this one is saved.
  const busy = redirectSaving || startup.busy || quit?.busy === true || access.busy;
  const siteName = (origin: string) => bookmarks?.find(site => site.origin === origin)?.name;
  const rules = redirects?.enabled ? Object.entries(redirects.hosts) : [];
  return <ChannelSettingsDialog sheet dismissOnBackdrop={!busy} title={t("client.appSettings")} closeDisabled={busy} onClose={onClose}>
    <div className="c3-settings-panels">
      <div className="c3-personal-setting-list">
        <ProfileSettingsRow name={profile.name || t("client.launcher.guest")} hint={t("client.launcher.defaultProfile")}
          identity="app-default" color={participantColor("app-default")} avatar={profile.avatar} onEdit={onEditProfile} />
        <AppearanceSettings />
        <section ref={redirectSection} className="c3-setting-row c3-setting-wide lr-redirect-settings" aria-label={t("client.redirect.allow")}>
          {redirects ? <SwitchItem label={t("client.redirect.allow")} description={t("client.redirect.hint")}
            checked={redirects.enabled} disabled={busy}
            onChange={enabled => void updateRedirects({ enabled })} /> : <h3>{t("client.redirect.allow")}</h3>}
          {rules.length > 0 && <div>
            <h3>{t("client.redirect.rules")}</h3>
            <ul className="lr-redirect-rules">
              {rules.map(([entry, host], index) => <li key={entry}>
                <span dir="ltr" className="lr-site-bookmark-target">{siteAddress(entry)} → {host}</span>
                <Btn icon="trash" quiet size="compact" textTooltip disabled={busy}
                  title={{ text: t("client.redirect.forget", { entry: siteAddress(entry) }) }}
                  onClick={event => {
                    if (event?.detail === 0) focusRule.current = index;
                    void updateRedirects({ entry, host });
                  }} />
              </li>)}
            </ul>
          </div>}
          {redirectError && <div className="c3-settings-error">
            <p role="alert">{t("client.redirect.settingsError")}</p>
            {!redirects && <Btn icon="refresh" size="compact" title="common.retry" cap="common.retry" onClick={() => void updateRedirects()} />}
          </div>}
        </section>
        <label className="c3-setting-row"><span className="c3-setting-name">{t("client.startup.open")}</span>
          <select className="lr-select" aria-label={t("client.startup.open")} value={startup.value} aria-busy={busy || undefined}
            onChange={event => { if (!busy) startup.onChange(event.target.value); }}>
            <option value="">{t("client.startup.launcher")}</option>
            <option value="owned" disabled={!startup.canStartOwned}>{t("client.startup.local")}</option>
            {startup.sites.map(origin => {
              const name = siteName(origin);
              return <option key={origin} value={origin} dir={name ? undefined : "ltr"}>{name || origin}</option>;
            })}
          </select>
          {startup.error && <p className="c3-settings-error" role="alert">{startup.error}</p>}
        </label>
        {quit && <label className="c3-setting-row"><span className="c3-setting-name">{t("client.quit.action")}</span>
          <select className="lr-select" value={quit.value ?? ""} aria-busy={busy || undefined}
            onChange={event => { if (!busy) quit.onChange(quitChoiceSchema.parse(event.target.value)); }}>
            {quit.value === undefined && <option value="" disabled hidden />}
            <option value="ask">{t("client.quit.ask")}</option>
            {quit.background && <option value="background">{controls.labels[lang].quitBackground}</option>}
            <option value="quit">{controls.labels[lang].quitPiik}</option>
          </select>
          {quit.value === "ask" && <p>{t("client.quit.askHint")}</p>}
          {quit.error && <p className="c3-settings-error" role="alert">{quit.error}</p>}
        </label>}
        {access.sites.length > 0 && <section className="c3-setting-row c3-setting-wide lr-app-access">
          <h3>{t("client.sites.appAccess")}</h3>
          <p>{t("client.sites.accessHint")}</p>
          <ul>{access.sites.map(site => {
            const name = siteName(site), address = siteAddress(site);
            return <li key={site}>
              <span className="lr-app-access-site">{name && <strong>{name}</strong>}<span dir="ltr">{address}</span></span>
              <ChannelInlineConfirm size="dense" quiet label={t("client.sites.revokeAction")} accessibleLabel={`${t("client.sites.revoke")} ${name || address}`}
                confirmLabel={t("client.sites.revoke")} question={t("client.sites.revokeNote")} disabled={busy} onConfirm={() => access.onRevoke(site)} />
            </li>;
          })}</ul>
          {access.error && <p className="c3-settings-error" role="alert">{access.error}</p>}
        </section>}
      </div>
    </div>
  </ChannelSettingsDialog>;
}
