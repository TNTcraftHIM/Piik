import { useId } from "react";
import { BrandMark } from "../../components/living/BrandMark";
import { CouchBench } from "../../components/living/CouchBench";
import { PawnSvg } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Glyph, type GlyphName } from "../../ui/icons";
import { DEFAULT_ROOM_LAYOUT, type RoomLayout } from "../../lib/room-preferences";
import "./channel-layout-choice.css";

const LAYOUTS = ["full", "minimal"] as const satisfies readonly RoomLayout[];
// The guide sample's friends, so the drawing seats the same people as the sample rooms.
const ADA = "sample-ada", BO = "sample-bo", DORA = "sample-dora";

/** A drawn control in the shared button look; the drawing is a picture, so nothing in it is a control. */
function Control({ icon, cap, className = "" }: { icon: GlyphName; cap?: CopyKey; className?: string }) {
  const { t } = useCopy();
  return <span className={`lr-btn is-dense ${className}`}><Glyph name={icon} />{cap && <span className="lr-cap">{t(cap)}</span>}</span>;
}

function Person({ identity, size }: { identity: string; size: "face" | "avatar" }) {
  return <span className={`c3-layout-drawing-${size}`}><PawnSvg color={participantColor(identity)} identity={identity} portrait /></span>;
}

/** What a friend is sharing: a dusk over hills, in the picture's own colours in both themes. */
function SharedPicture() {
  const id = useId();
  return <svg className="c3-layout-drawing-screen" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice">
    <defs><linearGradient id={`${id}-sky`} x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stopColor="#3b4f86" /><stop offset=".62" stopColor="#d9826b" /><stop offset="1" stopColor="#f2c27f" />
    </linearGradient></defs>
    <rect width="320" height="180" fill={`url(#${id}-sky)`} />
    <circle cx="214" cy="104" r="26" fill="#ffe2a6" />
    <path d="M0 180V112q40-30 86-12t80-14q52-20 92 8t62 10v76Z" fill="#7d5d86" />
    <path d="M0 180v-44q56-26 112-8t96-10q60-14 112 18v44Z" fill="#4a3f6b" />
    <path d="M0 180v-24q70-18 150-4t170-6v34Z" fill="#2b2a47" />
  </svg>;
}

/** The playing picture with its source bar, as the stage shows a friend's share. */
function PictureTile() {
  return <span className="c3-layout-drawing-tile">
    <SharedPicture />
    <span className="c3-layout-drawing-source">
      <Person identity={BO} size="face" />
      <strong>A little place to stay</strong><small>Bo</small>
      <span className="c3-layout-drawing-source-actions"><Glyph name="smile" size={16} /><Glyph name="eye" size={16} />
        <span className="c3-layout-drawing-count">2</span>
        <Control icon="eyeOff" cap="screen.stopWatching.short" className="is-quiet" /></span>
    </span>
  </span>;
}

function Couch() {
  return <span className="c3-layout-drawing-couch">
    <CouchBench width={256} compact />
    <span className="c3-layout-drawing-seats">
      {([[BO, "Bo"], [DORA, "Dora"], [ADA, "Ada"]] as const).map(([identity, name]) =>
        <span key={identity} className={`lr-pawn is-static${identity === ADA ? " is-you" : ""}`}>
          <PawnSvg color={participantColor(identity)} identity={identity} /><span className="lr-pawn-name">{name}</span></span>)}
    </span>
  </span>;
}

function Message({ identity, name, time, text }: { identity: string; name: string; time: string; text: CopyKey }) {
  const { t } = useCopy();
  return <span className="c3-layout-drawing-message">
    <Person identity={identity} size="avatar" />
    <span><span className="c3-layout-drawing-author"><strong>{name}</strong><small>{time}</small></span>{t(text)}</span>
  </span>;
}

function Chat() {
  const { t } = useCopy();
  return <span className="c3-layout-drawing-chat">
    <span className="c3-layout-drawing-messages">
      <Message identity={ADA} name="Ada" time="20:00" text="channel.interfaceControl.sample.hello" />
      <Message identity={BO} name="Bo" time="20:01" text="channel.interfaceControl.sample.reply" />
      <Message identity={DORA} name="Dora" time="20:02" text="channel.interfaceControl.sample.snacks" />
    </span>
    <span className="c3-layout-drawing-composer"><Glyph name="plus" /><span>{t("conversation.placeholder")}</span><Glyph name="send" /></span>
  </span>;
}

/** Joined voice controls, labelled where the room's own bar has room for their words. */
function VoiceControls({ labelled, options }: { labelled: boolean; options: boolean }) {
  return <span className="c3-layout-drawing-voice">
    <Control icon="microphone" cap={labelled ? "host.device.microphone" : undefined} className="is-tonal is-on" />
    <Control icon="headphones" cap={labelled ? "voice.listening.short" : undefined} className="is-tonal is-on" />
    {options && <Control icon="chevron" className="is-tonal" />}
  </span>;
}

function ShareAction({ labelled }: { labelled: boolean }) {
  return <span className="lr-btn-split">
    <Control icon="cast" cap={labelled ? "host.start" : undefined} className="is-primary is-split-main" />
    <Control icon="chevron" className="is-primary is-split-more" />
  </span>;
}

function Identity() {
  return <span className="c3-layout-drawing-identity"><Person identity={ADA} size="face" /><strong>Ada</strong>
    <Glyph name="pencil" size={16} /><Control icon="sliders" className="is-quiet" /></span>;
}

/** The room in one layout and form, drawn from the room's own parts at the size it has in a window. */
function RoomDrawing({ layout, phone }: { layout: RoomLayout; phone: boolean }) {
  const { t } = useCopy();
  const full = layout === "full";
  const room = t("channel.interfaceControl.sample.room");
  return <span className="c3-layout-drawing" data-layout={layout} data-form={phone ? "phone" : "desktop"}>
    {full && !phone && <span className="c3-layout-drawing-site">
      <BrandMark size={30} /><Glyph name="couch" size={20} /><strong>Friends</strong><Glyph name="chevron" size={16} /></span>}
    <span className="c3-layout-drawing-head">
      {phone ? <Control icon="sidebar" className="is-quiet" />
        : !full && <span className="c3-layout-drawing-mark"><BrandMark size={30} /><Glyph name="chevron" size={16} /></span>}
      <strong>{room}</strong>
      <Control icon="link" cap={phone ? "invite.room.short" : "invite.room.heading"} className="is-tonal" />
      {!phone && <span className="c3-layout-drawing-tools">
        <Control icon="pip" className="is-quiet" />
        <Control icon="chat" cap="conversation.chat" className={full ? "is-quiet is-on" : "is-quiet"} />
        <Control icon="users" cap="channel.people.users" className="is-quiet" />
      </span>}
      <span className="c3-layout-drawing-app"><Glyph name="check" size={16} />{!phone && "App"}</span>
      <Control icon="more" className="is-quiet" />
    </span>
    {full && !phone && <span className="c3-layout-drawing-rooms">
      <span className="c3-layout-drawing-label"><Glyph name="sidebar" size={16} /><strong>{t("channel.previewPage.rooms")}</strong><Glyph name="plus" size={16} /></span>
      <span className="c3-layout-drawing-room is-current"><Glyph name="couch" size={20} /><strong>{room}</strong>
        <span><Glyph name="lock" size={14} /><Glyph name="headphones" size={14} /><Person identity={ADA} size="face" /><Person identity={BO} size="face" /><Person identity={DORA} size="face" /></span></span>
      <span className="c3-layout-drawing-room"><Glyph name="star" size={20} /><strong>{t("channel.interfaceControl.sample.otherRoom")}</strong>
        <span><Glyph name="lock" size={14} /></span></span>
      <span className="c3-layout-drawing-personal">
        <span className="c3-layout-drawing-label">{t("channel.voiceDock.voiceControls")}<Glyph name="chevron" size={16} /></span>
        <span className="c3-layout-drawing-voice-row"><strong>{room}</strong>
          <VoiceControls labelled={false} options={false} /><Control icon="door" className="is-quiet is-danger" /></span>
        <ShareAction labelled />
        <Identity />
      </span>
    </span>}
    <span className="c3-layout-drawing-stage">
      {!full && !phone && <Control icon="sidebar" className="is-quiet c3-layout-drawing-sidebar" />}
      <PictureTile />
      {full && phone && <Chat />}
      <Couch />
    </span>
    {full && !phone && <Chat />}
    {(phone || !full) && <span className="c3-layout-drawing-bar">
      {!phone && <Identity />}
      <VoiceControls labelled={!phone} options />
      <Control icon="door" cap={phone ? undefined : "voice.leave.short"} className="is-quiet is-danger" />
      {phone && <Control icon="chat" className={full ? "is-tonal is-on" : "is-tonal"} />}
      <ShareAction labelled={!phone} />
    </span>}
  </span>;
}

/** Scale the drawing to its picture box: one factor for the whole room keeps every part in proportion. */
function fitDrawing(box: HTMLElement | null) {
  const drawing = box?.firstElementChild as HTMLElement | null | undefined;
  const view = box?.ownerDocument.defaultView;
  if (!box || !drawing || !view) return;
  const fit = () => {
    if (drawing.offsetWidth) box.style.setProperty("--drawing-scale", String(box.clientWidth / drawing.offsetWidth));
  };
  fit();
  if (!view.ResizeObserver) return;
  const observer = new view.ResizeObserver(fit);
  observer.observe(box);
  return () => observer.disconnect();
}

/** The choice between the room layouts while none is saved: a press applies its layout at once and stays reversible. */
export function ChannelLayoutChoice({ value, phone, onChange }: { value: RoomLayout; phone: boolean; onChange(value: RoomLayout): void }) {
  const { t } = useCopy();
  const id = useId();
  const [before, after] = t("channel.interfaceControl.changeLater").split("{mark}");
  return <section className="c3-layout-choice" aria-labelledby={`${id}-heading`}>
    <div className="c3-layout-choice-heading">
      <h3 id={`${id}-heading`}>{t("channel.interfaceControl.chooseYourView")}</h3>
      <p>{before}<BrandMark size={16} />{after}</p>
    </div>
    <div className="c3-layout-cards">
      {LAYOUTS.map(layout => <button key={layout} type="button" className={`lr-tile c3-layout-card${value === layout ? " is-selected" : ""}`}
        aria-pressed={value === layout} aria-labelledby={`${id}-${layout}`} aria-describedby={`${id}-${layout}-description`}
        onClick={() => onChange(layout)}>
        <span className="c3-layout-picture" ref={fitDrawing} aria-hidden="true"><RoomDrawing layout={layout} phone={phone} /></span>
        <span className="c3-layout-card-name">
          <strong id={`${id}-${layout}`}>{t(`channel.interfaceControl.${layout}`)}</strong>
          {layout === DEFAULT_ROOM_LAYOUT && <small>{t("channel.interfaceControl.default")}</small>}
          {value === layout && <Glyph name="check" size={20} />}
        </span>
        <span id={`${id}-${layout}-description`} className="c3-layout-card-description">{t(`channel.interfaceControl.${layout}Description`)}</span>
      </button>)}
    </div>
  </section>;
}
