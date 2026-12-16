import { useState, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { navigateTabs } from "../../ui/tab-navigation";
import { DisclosureSummary, Cap } from "./primitives";

const SECTIONS = ["picture", "sound"] as const;
const SECTION_ICONS = { picture: "tv", sound: "speaker" } as const;

// Presentation only. Capture, preferences and pending operations stay with the Host.
export function SharingSettings({ id, open, busy, stacked, source, presets, picture, pictureSummary, audio, audioQuality, audioQualitySummary, connection }: {
  id: string; open: boolean; busy?: boolean;
  /** The source picker's options for the chosen source. Each leads the section it belongs to. */
  source?: { picture?: ReactNode; sound?: ReactNode };
  /** Picture and sound are titled sections of one page, side by side where it is wide: for a surface that already has its own way to this page. */
  stacked?: boolean;
  presets: ReactNode; picture?: ReactNode; pictureSummary?: ReactNode; audio?: ReactNode; audioQuality?: ReactNode; audioQualitySummary?: ReactNode; connection?: ReactNode;
}) {
  const { t } = useCopy();
  const hasSound = Boolean(source?.sound || audio || audioQuality);
  const tabbed = hasSound && !stacked;
  const [tab, setTab] = useState<(typeof SECTIONS)[number]>("picture");
  const heading = (value: (typeof SECTIONS)[number]) => <h3 id={`${id}-${value}-title`} className="lr-sharing-heading">{t(`host.settings.${value}`)}</h3>;
  const pictureSection = <>
    {source?.picture}
    {presets}
    {picture ? <details className="lr-sharing-picture-details">
      <DisclosureSummary aria-label={t("host.settings.pictureDetails")}>
        {t("host.settings.pictureDetails")}
        {pictureSummary}
      </DisclosureSummary>
      <div>{picture}</div>
    </details> : null}
  </>;
  const soundSection = <div className="lr-sharing-audio-controls">
    {source?.sound}
    {audio}
    {audio && audioQuality ? <details className="lr-sharing-audio-details">
      <DisclosureSummary>{t("host.advanced.audio")}
        {audioQualitySummary}</DisclosureSummary>
      <div>{audioQuality}</div>
    </details> : audioQuality}
  </div>;
  return <div id={id} className={`lr-sharing-settings lr-door-reveal${open ? " is-open" : ""}`}>
    <div>{open ? <section className="lr-sharing-panel" aria-label={t("host.advanced")} aria-busy={busy}>
      {stacked ? <div className="lr-sharing-sections">
        <section className="lr-sharing-section" aria-labelledby={`${id}-picture-title`}>{heading("picture")}{pictureSection}</section>
        {hasSound && <section className="lr-sharing-section" aria-labelledby={`${id}-sound-title`}>{heading("sound")}{soundSection}</section>}
      </div> : <>
        {tabbed && <div className="lr-toggle lr-sharing-tabs" role="tablist" aria-label={t("host.advanced")} onKeyDown={navigateTabs}>
          {SECTIONS.map(value => <button key={value} type="button" role="tab"
            id={`${id}-${value}-tab`} className={tab === value ? "is-selected" : undefined}
            aria-label={t(`host.settings.${value}`)} aria-selected={tab === value}
            aria-controls={`${id}-${value}`} tabIndex={tab === value ? 0 : -1} onClick={() => setTab(value)}>
            <Glyph name={SECTION_ICONS[value]} size={18} /><Cap k={`host.settings.${value}`} />
          </button>)}
        </div>}
        <section id={`${id}-picture`} className="lr-sharing-section" role={tabbed ? "tabpanel" : undefined} tabIndex={0}
          aria-label={tabbed ? undefined : t("host.settings.picture")}
          aria-labelledby={tabbed ? `${id}-picture-tab` : undefined} hidden={tabbed && tab !== "picture"}>
          {pictureSection}
        </section>
        {tabbed && <section id={`${id}-sound`} className="lr-sharing-section" role="tabpanel" tabIndex={0}
          aria-labelledby={`${id}-sound-tab`} hidden={tab !== "sound"}>
          {tab === "sound" && soundSection}
        </section>}
      </>}
      {connection ? <details className="lr-sharing-connection">
        <DisclosureSummary aria-label={t("host.settings.connection")}>
          {t("host.settings.connection")}
        </DisclosureSummary>
        <div>{connection}</div>
      </details> : null}
    </section> : null}</div>
  </div>;
}
