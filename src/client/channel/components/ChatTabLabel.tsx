import { useCopy } from "../../ui/copy";

/** The chat's name on a tab, marked while it holds messages this person has not read. */
export function ChatTabLabel({ unread }: { unread: boolean }) {
  const { t } = useCopy();
  return <span className={unread ? "c3-room-list-unread" : undefined}>{t("conversation.chat")}
    {unread && <span className="visually-hidden"> {t("room.item.unread")}</span>}</span>;
}
