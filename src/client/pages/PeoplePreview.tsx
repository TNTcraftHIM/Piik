import { useState } from "react";
import { PawnSvg } from "../components/living/Pawn";
import { participantColor } from "../components/living/participant-color";
import { useCopy } from "../ui/copy";
import { PawnAppearancePreview } from "./PawnAppearancePreview";

const HOST_ID = "d27a938b-61f5-4ab2-b8e4-3fc090c3ae18";

export function PeoplePreview() {
  const { lang } = useCopy();
  const en = lang === "en";
  const [guides, setGuides] = useState(false);
  return <section id="people-preview" className="cp-section">
    <header className="cp-section-head"><span className="cp-number">05</span>
      <h2>{en ? "Participants" : "参与者"}</h2>
    </header>
    <PawnAppearancePreview guides={guides} onGuides={setGuides} />
    <div className="cp-people-room" data-guides={guides || undefined}>
      <div className="cp-sync" role="group" aria-label={en ? "The same room owner in two places" : "同一位房主，两个位置"}>
        <span><PawnSvg color={participantColor(HOST_ID)} identity={HOST_ID} host /><small>{en ? "Room owner’s view" : "房主这边"}</small></span>
        <span className="cp-sync-caption">{en ? "One person, the same gesture" : "同一个人，同一个小动作"}</span>
        <span><PawnSvg color={participantColor(HOST_ID)} identity={HOST_ID} host /><small>{en ? "Another participant’s view" : "其他参与者那边"}</small></span>
      </div>
    </div>
  </section>;
}
