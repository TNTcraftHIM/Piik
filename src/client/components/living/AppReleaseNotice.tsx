import { useEffect, useId, useState } from "react";
import type { ReleaseUpdateNotice } from "../../lib/release-update";
import { isDeferredModuleFailure } from "../../lib/deferred-module-failure";
import { chineseOrEnglish } from "../../locales";
import { ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import { useCopy, type CopyKey } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import { Glyph } from "../../ui/icons";
import { Tooltip } from "./Tooltip";
import { Btn } from "./primitives";

const labels: Record<ReleaseUpdateNotice["kind"], CopyKey> = {
  "update-available": "client.update.available",
  "major-update": "client.update.major",
  "different-build": "client.update.differentBuild",
  "official-release": "client.update.official",
};

export function AppReleaseNotice({ update }: { update: ReleaseUpdateNotice }) {
  const { lang, t } = useCopy();
  const warningId = useId();
  const [viewedRelease, setViewedRelease] = useState<ReleaseUpdateNotice | null>(null);
  const major = update.kind === "major-update";
  const headline = update.headline?.[chineseOrEnglish(lang) === "zh" ? "zh-CN" : "en"];
  const label = `${t(labels[update.kind])} ${update.version}`;
  const caption = major || update.kind === "update-available" ? t("client.update.download", { version: update.version }) : label;
  return <><div className="lr-client-release">
    {major && <button id={warningId} className="lr-client-release-warning" type="button"
      onClick={() => setViewedRelease(update)} aria-haspopup="dialog" aria-label={t("client.update.majorHint")}>
      {t("client.update.majorHint")}
    </button>}
    {headline && <div className="lr-client-release-headline">
      <strong>{headline.title}</strong>
      {headline.description && <p>{headline.description}</p>}
    </div>}
    <div className="lr-client-release-actions">
      <Btn icon="book" title="client.update.notes" cap="client.update.notes" size="compact" quiet
        onClick={() => setViewedRelease(update)} />
      <Tooltip kind="update-available" text={major ? t("client.update.majorHint") : label}>
        <a className="lr-btn lr-client-update" href={update.url} target="_blank" rel="noopener noreferrer"
          aria-label={label} aria-describedby={major ? warningId : undefined}>
          <Glyph name={major ? "alert" : "arrowUp"} size={17} />
          <span>{caption}</span>
        </a>
      </Tooltip>
    </div>
    <a className="lr-client-release-mirror" href="https://atomgit.com/TNTcraftHIM/Piik/releases"
      target="_blank" rel="noopener noreferrer" aria-label={t("client.update.downloads")}>
      {t("client.update.downloads")}
      <span aria-hidden="true"> ↗</span>
    </a>
  </div>
    {viewedRelease && <AppReleaseNotes update={viewedRelease} onClose={() => setViewedRelease(null)} />}
  </>;
}

function AppReleaseNotes({ update, onClose }: { update: ReleaseUpdateNotice; onClose(): void }) {
  const { t } = useCopy();
  const body = update.body?.trim() ? update.body : "";
  const { error, run } = useSettingsAction(true, body);
  const [rendered, setRendered] = useState<{ body: string; html: string } | null>(null);
  useEffect(() => {
    if (!body) return;
    void run(async () => {
      try { return await import("../../lib/release-notes"); }
      catch (cause) { throw isDeferredModuleFailure(cause) ? cause : new Error("deferred_module_load_failed"); }
    }, ({ renderReleaseNotes }) => {
      setRendered({ body, html: renderReleaseNotes(body) });
    });
  }, [body, run]);
  const html = !body ? "" : rendered?.body === body ? rendered.html : null;
  return <ChannelSettingsDialog title={t("client.update.notes")} caption={`Piik ${update.version}`}
    dismissOnBackdrop error={error} onClose={onClose}>
    <div className="c3-settings-panels">
      {html ? <article className="lr-release-notes" dangerouslySetInnerHTML={{ __html: html }} />
        : html === "" ? <p>{t("client.update.notesEmpty")}</p> : null}
      <p className="lr-release-original"><a href={update.releaseURL} target="_blank" rel="noopener noreferrer">
        {t("client.update.releasePage")}<span aria-hidden="true"> ↗</span>
      </a></p>
    </div>
  </ChannelSettingsDialog>;
}
