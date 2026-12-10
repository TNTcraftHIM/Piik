import { useEffect, useState } from "react";
import { z } from "zod";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { Btn } from "../components/living/primitives";
import { launcherPost } from "../lib/launcher-request";
import { useCopy } from "../ui/copy";
import controls from "../ui/window-controls.json";

export const quitChoiceSchema = z.enum(["ask", "background", "quit"]);
export const quitPreferenceSchema = z.string().min(1).transform(choice => quitChoiceSchema.safeParse(choice).data);
const stateSchema = z.object({ quitPreference: quitPreferenceSchema, quitBackgroundSupported: z.boolean() });

export function AppQuitSettings({ onClose }: { onClose(): void }) {
  const { lang, t } = useCopy();
  const [state, setState] = useState<z.infer<typeof stateSchema>>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const read = new AbortController();
    setFailed(false);
    void fetch("/api/app-launcher", { cache: "no-store", signal: read.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const current = stateSchema.parse(await response.json());
      if (!read.signal.aborted) setState(current);
    }).catch(() => { if (!read.signal.aborted) setFailed(true); });
    return () => read.abort();
  }, [retry]);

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

  return <ChannelSettingsDialog compact title={t("client.appSettings")} closeDisabled={saving} onClose={onClose}>
    <div className="c3-settings-panels">
      {state ? <label className="c3-setting-row"><span>{t("client.quit.action")}</span>
        <select className="lr-select" value={state.quitPreference ?? ""} disabled={saving} onChange={event => void save(quitChoiceSchema.parse(event.target.value))}>
          {state.quitPreference === undefined && <option value="" disabled hidden />}
          <option value="ask">{t("client.quit.ask")}</option>
          {state.quitBackgroundSupported && <option value="background">{controls.labels[lang].quitBackground}</option>}
          <option value="quit">{controls.labels[lang].quitPiik}</option>
        </select>
      </label> : !failed && <p role="status">{t("common.loading")}</p>}
      {failed && <p role="alert">{t(state ? "client.connect.saveFailed" : "client.launch.loadFailed")}
        {!state && <Btn icon="refresh" title="common.retry" cap="common.retry" onClick={() => setRetry(n => n + 1)} />}
      </p>}
    </div>
  </ChannelSettingsDialog>;
}
