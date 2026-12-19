import { useEffect, useId, useState } from "react";
import majorVersion from "semver/functions/major";
import type { ReleaseUpdateNotice } from "../../lib/release-update";
import { isDeferredModuleFailure } from "../../lib/deferred-module-failure";
import { chineseOrEnglish } from "../../locales/meta";
import { ChannelSettingsDialog } from "../../channel/components/ChannelSettingsDialog";
import { useCopy, type CopyKey } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import { Glyph } from "../../ui/icons";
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
  const caption = t("client.update.download", { version: update.version });
  const title = headline && (major || update.kind === "update-available") ? headline.title : label;
  return <><div className="lr-client-release">
    <div className="lr-client-release-headline">
      <strong>{title}</strong>
      {major && <p id={warningId} className="lr-client-release-warning">
        {t("client.update.majorHint", { major: String(majorVersion(update.version)) })}
      </p>}
      {headline?.description && <p className="lr-client-release-summary">{headline.description}</p>}
    </div>
    <div className="lr-client-release-actions">
      <Btn icon="book" title="client.update.notes" cap="client.update.notes" size="compact" quiet
        onClick={() => setViewedRelease(update)} />
      <div className="lr-client-release-downloads">
        <a className="lr-btn is-compact lr-client-update" href={update.url} target="_blank" rel="noopener noreferrer"
          aria-describedby={major ? warningId : undefined}>
          <Glyph name={major ? "alert" : "arrowDown"} size={18} />
          <span>{caption}</span>
        </a>
        <a className="lr-client-release-mirror" href="https://atomgit.com/TNTcraftHIM/Piik/releases"
          target="_blank" rel="noopener noreferrer">
          {t("client.update.downloads")}<span aria-hidden="true"> ↗</span>
        </a>
      </div>
    </div>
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
