import { joinCompleteSentences, useCopy } from "../../ui/copy";
import type { RoomClosure } from "../use-room-closure";

/** What a closed room says, under the name of the App or server that holds it. */
export function RoomClosureText({ closure: { holder, message, next, shareEnded, voiceEnded } }: { closure: RoomClosure }) {
  const { t, lang } = useCopy();
  return <>{holder && <strong>{t(holder)}</strong>}
    <p>{joinCompleteSentences(lang, [t(message), next && t(next), shareEnded && t("room.offline.shareEnded"),
      voiceEnded && t("room.offline.voiceEnded")])}</p></>;
}
