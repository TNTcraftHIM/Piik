import type { ComponentProps, ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
import "./channel-removal-row.css";

/** One thing that can be cleared or deleted: its name and what is lost, then its confirmed action. The result stands below. */
export function ChannelRemovalRow({ title, scope, children, ...action }: {
  title: string; scope: ReactNode; children?: ReactNode;
} & ComponentProps<typeof ChannelInlineConfirm>) {
  return <div className="c3-removal-row">
    <div><strong>{title}</strong><p>{scope}</p></div>
    <ChannelInlineConfirm {...action} />
    {children}
  </div>;
}

/** Deletes a room with its data, or only takes it out of this channel's list. */
export function ChannelRoomRemoval({ deleteData, question, busy, disabled, onDelete, children }: {
  deleteData: boolean; question: string; busy?: boolean; disabled?: boolean; onDelete(): void; children?: ReactNode;
}) {
  const { t } = useCopy();
  const title = t(deleteData ? "room.action.delete" : "room.action.remove");
  return <ChannelRemovalRow title={title} scope={t(deleteData ? "room.settings.deleteScope" : "room.settings.removeScope")}
    label={t(deleteData ? "room.action.delete.short" : "room.action.remove.short")} accessibleLabel={title}
    question={question} busy={busy} disabled={disabled} onConfirm={onDelete}>{children}</ChannelRemovalRow>;
}
