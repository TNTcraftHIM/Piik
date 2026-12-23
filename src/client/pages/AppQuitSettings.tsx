import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import "../channel/components/channel-personal-settings.css";
import { AppearanceSettings } from "../components/living/AppearanceSettings";
import { siteAddress } from "../components/living/SiteRow";
import { Btn, SwitchItem } from "../components/living/primitives";
import { launcherPost } from "../lib/launcher-request";
import { refreshRedirects, watchLauncherFocus, type RedirectChange, type RedirectSettings } from "../lib/launcher-redirects";
import { useCopy } from "../ui/copy";
import controls from "../ui/window-controls.json";
import { readBookmarks } from "./AppSiteBookmarks";

export const quitChoiceSchema = z.enum(["ask", "background", "quit"]);
export const quitPreferenceSchema = z.string().min(1).transform(choice => quitChoiceSchema.safeParse(choice).data);
const stateSchema = z.object({ quitPreference: quitPreferenceSchema, quitBackgroundSupported: z.boolean() });

export function AppQuitSettings({ onClose, available, startup }: {
  onClose(): void; available: boolean;
  startup?: {
    value: string; canStartOwned: boolean; sites: readonly string[]; busy: boolean;
    error?: string; onChange(value: string): void;
  };
}) {
  const { lang, t } = useCopy();
  const [state, setState] = useState<z.infer<typeof stateSchema>>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [redirects, setRedirects] = useState<RedirectSettings>();
  const [redirectError, setRedirectError] = useState(false);
  const redirectRead = useRef<AbortController | null>(null);
  const redirectSection = useRef<HTMLElement>(null);
  const focusRule = useRef<number | null>(null);
  async function updateRedirects(change?: RedirectChange) {
    redirectRead.current?.abort();
    const read = redirectRead.current = new AbortController();
    if (change) setSaving(true);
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
      if (change) setSaving(false);
    }
  }
  const onFocus = useEffectEvent(() => { if (!saving) void updateRedirects(); });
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
    if (!section || saving || index === null) return;
    focusRule.current = null;
    const buttons = section.querySelectorAll<HTMLButtonElement>(".lr-redirect-rules button");
    (buttons[index] ?? buttons[index - 1] ?? section.querySelector("button"))?.focus();
  }, [saving, redirects]);
  useEffect(() => {
    if (!available) return;
    const read = new AbortController();
    setFailed(false);
    void fetch("/api/app-launcher", { cache: "no-store", signal: read.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const current = stateSchema.parse(await response.json());
      if (!read.signal.aborted) setState(current);
    }).catch(() => { if (!read.signal.aborted) setFailed(true); });
    return () => read.abort();
  }, [available, retry]);
  // A site opens on startup under the name its bookmark gives it; one without a bookmark shows its address.
  const [siteNames, setSiteNames] = useState<ReadonlyMap<string, string>>();
  const choosesStartup = startup !== undefined;
  useEffect(() => {
    if (!choosesStartup) return;
    const read = new AbortController();
    readBookmarks(read.signal).then(bookmarks => {
      if (!read.signal.aborted) setSiteNames(new Map(bookmarks.map(({ origin, name }) => [origin, name])));
    }, () => {});
    return () => read.abort();
  }, [choosesStartup]);

  async function save(choice: z.infer<typeof quitChoiceSchema>) {
    setSaving(true);
    setFailed(false);
    try {
      const result = await launcherPost("quit-preference", choice);
      if (!result.ok) throw new Error();
      const saved = quitChoiceSchema.parse(await result.json());
      setState(current => current && { ...current, quitPreference: saved });
    } catch { setFailed(true); }
    finally { setSaving(false); }
  }

  const busy = saving || startup?.busy === true;
  const rules = redirects?.enabled ? Object.entries(redirects.hosts) : [];
  return <ChannelSettingsDialog sheet dismissOnBackdrop={!busy} title={t("client.appSettings")} closeDisabled={busy} onClose={onClose}>
    <div className="c3-settings-panels">
      <div className="c3-personal-setting-list">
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
        {startup && <label className="c3-setting-row"><span className="c3-setting-name">{t("client.startup.open")}</span>
          <select className="lr-select" aria-label={t("client.startup.open")} value={startup.value} disabled={busy}
            onChange={event => startup.onChange(event.target.value)}>
            <option value="">{t("client.startup.launcher")}</option>
            <option value="owned" disabled={!startup.canStartOwned}>{t("client.startup.local")}</option>
            {startup.sites.map(origin => {
              const name = siteNames?.get(origin);
              return <option key={origin} value={origin} dir={name ? undefined : "ltr"}>{name || origin}</option>;
            })}
          </select>
          {startup.error && <p role="alert" className="c3-settings-error">{startup.error}</p>}
        </label>}
        {state ? <label className="c3-setting-row"><span className="c3-setting-name">{t("client.quit.action")}</span>
          <select className="lr-select" value={state.quitPreference ?? ""} disabled={busy} onChange={event => void save(quitChoiceSchema.parse(event.target.value))}>
            {state.quitPreference === undefined && <option value="" disabled hidden />}
            <option value="ask">{t("client.quit.ask")}</option>
            {state.quitBackgroundSupported && <option value="background">{controls.labels[lang].quitBackground}</option>}
            <option value="quit">{controls.labels[lang].quitPiik}</option>
          </select>
        </label> : available && !failed && <p role="status">{t("common.loading")}</p>}
      </div>
      {failed && <div className="c3-settings-error"><p role="alert">{t(state ? "client.connect.saveFailed" : "client.launch.loadFailed")}</p>
        {!state && <Btn icon="refresh" size="compact" title="common.retry" cap="common.retry" onClick={() => setRetry(n => n + 1)} />}
      </div>}
    </div>
  </ChannelSettingsDialog>;
}
