import type { ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { navigateTabs } from "../../ui/tab-navigation";
import { DisclosureSummary, Cap } from "./primitives";

const SECTIONS = ["picture", "sound"] as const;
const SECTION_ICONS = { picture: "tv", sound: "speaker" } as const;
export type SharingSection = (typeof SECTIONS)[number];
/** The section a tabbed panel shows; its surface keeps it. */
export type SharingTab = { selected: SharingSection; onSelect(section: SharingSection): void };

// Presentation only. Capture, preferences and pending operations stay with the Host.
export function SharingSettings({ id, busy, tab, source, presets, picture, pictureSummary, audio, audioQuality, audioQualitySummary, connection }: {
  id: string; busy?: boolean;
  /** The source picker's options for the chosen source. Each leads the section it belongs to. */
  source?: { picture?: ReactNode; sound?: ReactNode };
  /** Picture and sound as tabs. Without it they are titled sections of one page, side by side where it is wide: for a surface that already has its own way to this page. */
  tab?: SharingTab;
  presets: ReactNode; picture: ReactNode; pictureSummary: ReactNode; audio?: ReactNode; audioQuality: ReactNode; audioQualitySummary: ReactNode; connection?: ReactNode;
}) {
  const { t } = useCopy();
  const sections = {
    picture: <>
      {source?.picture}
      {presets}
      <details className="lr-sharing-picture-details">
        <DisclosureSummary aria-label={t("host.settings.pictureDetails")}>
          {t("host.settings.pictureDetails")}
          {pictureSummary}
        </DisclosureSummary>
        <div>{picture}</div>
      </details>
    </>,
    sound: <div className="lr-sharing-audio-controls">
      {source?.sound}
      {audio}
      {audio ? <details className="lr-sharing-audio-details">
        <DisclosureSummary>{t("host.advanced.audio")}
          {audioQualitySummary}</DisclosureSummary>
        <div>{audioQuality}</div>
      </details> : audioQuality}
    </div>,
  };
  return <section id={id} className="lr-sharing-settings" aria-label={t("host.advanced")} aria-busy={busy}>
    {tab ? <>
      <div className="lr-toggle lr-sharing-tabs" role="tablist" aria-label={t("host.advanced")} onKeyDown={navigateTabs}>
        {SECTIONS.map(value => <button key={value} type="button" role="tab"
          id={`${id}-${value}-tab`} className={tab.selected === value ? "is-selected" : undefined}
          aria-label={t(`host.settings.${value}`)} aria-selected={tab.selected === value}
          aria-controls={`${id}-${value}`} tabIndex={tab.selected === value ? 0 : -1} onClick={() => tab.onSelect(value)}>
          <Glyph name={SECTION_ICONS[value]} size={18} /><Cap k={`host.settings.${value}`} />
        </button>)}
      </div>
      {/* The sound section reads the machine's devices, so it mounts when it shows; the picture section keeps its open details. */}
      {SECTIONS.map(value => <section key={value} id={`${id}-${value}`} className="lr-sharing-section" role="tabpanel" tabIndex={0}
        aria-labelledby={`${id}-${value}-tab`} hidden={tab.selected !== value}>
        {(value === "picture" || tab.selected === value) && sections[value]}
      </section>)}
    </> : <div className="lr-sharing-sections">
      {SECTIONS.map(value => <section key={value} className="lr-sharing-section" aria-labelledby={`${id}-${value}-title`}>
        <h3 id={`${id}-${value}-title`} className="lr-sharing-heading">{t(`host.settings.${value}`)}</h3>{sections[value]}
      </section>)}
    </div>}
    {connection ? <details className="lr-sharing-connection">
      <DisclosureSummary aria-label={t("host.settings.connection")}>
        {t("host.settings.connection")}
      </DisclosureSummary>
      <div>{connection}</div>
    </details> : null}
  </section>;
}
