import { Glyph } from "../../ui/icons";
import { useId } from "react";
import { Chip, DisclosureSummary } from "../../components/living/primitives";
import { useCopy, type Copy } from "../../ui/copy";
import type { RoomLayout } from "../../lib/room-preferences";
import "./channel-interface-control.css";

/** The two room layouts with what each puts first; the place menu and the first-use choice offer the same pair. */
export const interfaceOptions = (t: Copy["t"]) => [
  { value: "full", label: t("channel.interfaceControl.full"),
    description: t("channel.interfaceControl.fullDescription") },
  { value: "minimal", label: t("channel.interfaceControl.minimal"),
    description: t("channel.interfaceControl.minimalDescription") },
] as const;

function LayoutThumbnail({ layout }: { layout: RoomLayout }) {
  const full = layout === "full";
  return <svg className="c3-layout-thumbnail" viewBox="0 0 140 68" aria-hidden="true">
    <rect x="1" y="1" width="138" height="66" rx="5" fill="var(--paper)" stroke="var(--control-edge)" />
    {full && <>
      <path d="M32 2v64m72-64v64" stroke="var(--line)" />
      <rect x="4" y="11" width="25" height="9" rx="3" fill="var(--control-selected)" />
      <path d="M8 16h15M8 28h12M8 40h15" stroke="var(--muted)" strokeWidth="2" strokeLinecap="round" />
      <g transform="translate(109 10)"><Glyph name="chat" size={17} /></g>
      <path d="M111 35h20m-20 7h14" stroke="var(--muted)" strokeWidth="2" strokeLinecap="round" />
    </>}
    <g transform={full ? "translate(50 5)" : "translate(44 6)"}>
      <Glyph name="tv" size={full ? 38 : 52} />
    </g>
    {full && <g transform="translate(56 40)" color="var(--couch-dark)"><Glyph name="couch" size={25} /></g>}
  </svg>;
}

/** An optional first-use choice: either card applies its layout, which retires the suggestion. */
export function ChannelInterfaceSuggestion({ value, onChange }: {
  value: RoomLayout; onChange(value: RoomLayout): void;
}) {
  const { t } = useCopy();
  const headingId = useId();
  return <details className="c3-interface-suggestion">
    <DisclosureSummary id={headingId}>{t("channel.interfaceControl.chooseYourView")}</DisclosureSummary>
    <div className="c3-interface-options" role="group" aria-labelledby={headingId}>
      {interfaceOptions(t).map(option => <Chip key={option.value} selected={value === option.value}
        title={`${option.label}: ${option.description}`} onClick={() => onChange(option.value)}>
        <LayoutThumbnail layout={option.value} />
        <span className="c3-interface-option-label">{option.label}{option.value === "full" && <small>{t("channel.interfaceControl.default")}</small>}</span>
        <span className="c3-interface-option-description">{option.description}</span>
      </Chip>)}
    </div>
    <p>{t("channel.interfaceControl.changeLater", { interface: t("channel.interfaceControl.interface") })}</p>
  </details>;
}
