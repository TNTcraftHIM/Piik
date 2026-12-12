import { locales } from "../../locales";
import { useRotatingText } from "../../ui/use-text-rotation";
import { ChannelIdentityMark } from "./ChannelIdentity";
import { useCopy } from "../../ui/copy";

export type ChannelEntry = { kind: "entry" | "site" };

/** The channel entry and no-room states share the same welcome composition. */
export function ChannelRoomStart({ entry }: { entry: ChannelEntry }) {
  const { t } = useCopy();
  const arriving = entry.kind === "entry";
  return <div className="c3-room-start is-entry">
    <span className="c3-room-start-mark"><ChannelIdentityMark icon="couch" size={38} /></span>
    <div><h3>{t(arriving ? "channel.roomStart.welcome" : "channel.roomStart.noRoomsYet")}</h3>
      <p>{t(arriving ? "channel.roomStart.entryHint" : "channel.roomStart.createHint")}</p></div>
  </div>;
}

export function ChatGreeting() {
  const { lang, t } = useCopy();
  const line = useRotatingText(locales[lang].playful.chat, lang, { rotate: false });
  return line ?? t("channel.roomStart.noMessagesYet");
}
