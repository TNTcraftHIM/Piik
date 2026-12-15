import { useEffect, useState } from "react";
import { z } from "zod";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import "../channel/components/channel-personal-settings.css";
import { AppearanceSettings } from "../components/living/AppearanceSettings";
import { Btn } from "../components/living/primitives";
import { launcherPost } from "../lib/launcher-request";
import { useCopy } from "../ui/copy";
import controls from "../ui/window-controls.json";

export const quitChoiceSchema = z.enum(["ask", "background", "quit"]);
export const quitPreferenceSchema = z.string().min(1).transform(choice => quitChoiceSchema.safeParse(choice).data);
const stateSchema = z.object({ quitPreference: quitPreferenceSchema, quitBackgroundSupported: z.boolean() });

export function AppQuitSettings({ onClose, available }: { onClose(): void; available: boolean }) {
  const { lang, t } = useCopy();
  const [state, setState] = useState<z.infer<typeof stateSchema>>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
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

  // The launcher's personal settings: the same sheet and list as a room's Personal settings.
  return <ChannelSettingsDialog sheet dismissOnBackdrop={!saving} title={t("client.appSettings")} closeDisabled={saving} onClose={onClose}>
    <div className="c3-settings-panels">
      <div className="c3-personal-setting-list">
        <AppearanceSettings />
        {state ? <label className="c3-setting-row"><span className="c3-setting-name">{t("client.quit.action")}</span>
          <select className="lr-select" value={state.quitPreference ?? ""} disabled={saving} onChange={event => void save(quitChoiceSchema.parse(event.target.value))}>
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
