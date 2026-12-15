import { useId, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { BrandMark } from "../../components/living/BrandMark";
import { Pawn, SKY, YOU } from "../../components/living/Comic";
import { CouchShape } from "../../components/living/CouchBench";
import { useCopy } from "../../ui/copy";
import type { RoomLayout } from "../../lib/room-preferences";
import "./channel-layout-choice.css";

const LAYOUTS = ["full", "minimal"] as const satisfies readonly RoomLayout[];
const FRIEND = "var(--pawn-5)";

const who = (color: string) => ({ "--mini-who": color }) as CSSProperties;

/** Three friends on the shared couch, at a size a miniature can hold. */
function MiniCouch() {
  return <svg className="c3-layout-mini-couch" viewBox="0 0 240 116" aria-hidden="true">
    <g transform="translate(0 8)"><CouchShape width={240} /></g>
    <Pawn x={72} yb={92} s={24} color={SKY} />
    <Pawn x={120} yb={92} s={24} color={FRIEND} />
    <Pawn x={168} yb={92} s={24} color={YOU} />
  </svg>;
}

/** Both previews use the same landscape scene to show how much room the screen gets. */
function LayoutMiniature({ layout }: { layout: RoomLayout }) {
  const full = layout === "full";
  return <span className="c3-layout-mini" data-layout={layout} aria-hidden="true">
    <span className="c3-layout-mini-top"><BrandMark /><span className="c3-layout-mini-title" /></span>
    {full && <span className="c3-layout-mini-rail">
      <span className="c3-layout-mini-room is-current"><span /><i style={who(SKY)} /><i style={who(FRIEND)} /><i style={who(YOU)} /></span>
      <span className="c3-layout-mini-room"><span /></span>
      <span className="c3-layout-mini-self" style={who(YOU)}><span /></span>
    </span>}
    <span className="c3-layout-mini-tv"><svg viewBox="0 0 160 100" preserveAspectRatio="xMidYMax slice">
      {/* A shared picture on the television: hills under a low sun. */}
      <circle cx="114" cy="38" r="11" fill="var(--couch)" />
      <path d="M0 100V68q28-22 56-6t50-8q30-10 54 12v34Z" fill="var(--frame-highlight)" />
      <path d="M0 100V84q40-14 82-4t78-2v22Z" fill="var(--frame)" />
    </svg></span>
    <MiniCouch />
    {full && <span className="c3-layout-mini-chat">
      <span className="c3-layout-mini-message" style={who(SKY)}><span /><span /></span>
      <span className="c3-layout-mini-message" style={who(YOU)}><span /><span /></span>
      <span className="c3-layout-mini-message" style={who(FRIEND)}><span /><span /></span>
      <span className="c3-layout-mini-composer" />
    </span>}
    <span className="c3-layout-mini-bar"><span className="c3-layout-mini-self" style={who(YOU)}><span /></span><i /><i /><i /></span>
  </span>;
}

/** The overview choice between the room layouts: a press applies its layout at once and stays reversible. */
export function ChannelLayoutChoice({ value, onChange }: { value: RoomLayout; onChange(value: RoomLayout): void }) {
  const { t } = useCopy();
  const id = useId();
  const [pointed, setPointed] = useState<RoomLayout>();
  const [focused, setFocused] = useState<RoomLayout>();
  const preview = pointed ?? focused;
  const [before, after] = t("channel.interfaceControl.changeLater").split("{mark}");
  return <section className="c3-layout-choice" aria-labelledby={`${id}-heading`}>
    <h3 id={`${id}-heading`}>{t("channel.interfaceControl.chooseYourView")}</h3>
    <div className="c3-layout-options">
      {LAYOUTS.map(layout => <button key={layout} type="button" className={`lr-tile c3-layout-option${value === layout ? " is-selected" : ""}`}
        data-preview={preview === layout || undefined}
        aria-pressed={value === layout} aria-labelledby={`${id}-${layout}`} aria-describedby={`${id}-${layout}-description`}
        onPointerEnter={event => { if (event.pointerType === "mouse") setPointed(layout); }}
        onPointerLeave={() => setPointed(undefined)}
        onFocus={event => { if (event.currentTarget.matches(":focus-visible")) { setPointed(undefined); setFocused(layout); } }}
        onBlur={() => setFocused(undefined)}
        onClick={event => {
          // A view transition slides Full's room column in or out while the page settles beneath it.
          const page = event.currentTarget.ownerDocument;
          if (layout !== value && "startViewTransition" in page) page.startViewTransition(() => flushSync(() => onChange(layout)));
          else onChange(layout);
        }}>
        <LayoutMiniature layout={layout} />
        <span id={`${id}-${layout}`} className="c3-layout-option-label">{t(`channel.interfaceControl.${layout}`)}</span>
      </button>)}
    </div>
    <div className="c3-layout-notes">
      <div className="c3-layout-descriptions">
        {LAYOUTS.map(layout => <span key={layout} id={`${id}-${layout}-description`}
          data-current={(preview ?? value) === layout || undefined}>
          {t(`channel.interfaceControl.${layout}Description`)}
        </span>)}
      </div>
      <p>{before}<BrandMark size={16} />{after}</p>
    </div>
  </section>;
}
