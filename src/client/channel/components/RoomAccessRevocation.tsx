import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import { useCopy } from "../../ui/copy";
import { useSettingsAction, type ClosedFormOutcome } from "../../ui/use-settings-action";
import { memberName } from "../member-name";
import { userProfile } from "../presentation";
import type { ChannelRoom } from "../protocol";
import type { ChannelController } from "../types";
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./room-access-revocation.css";

/** Whose access this viewer can remove: the holders the room names to its creator, who cannot remove their own. A public room admits everyone. */
export const roomMembers = (room: ChannelRoom): string[] =>
  room.access === "private" ? room.members?.filter(id => id !== room.creatorId) ?? [] : [];

/** Removes a person's access to a private room, from the room's own list and from the person's card alike. */
export function RoomAccessRevocation({ channel, room, userId, disabled, report, onLeave }: {
  channel: ChannelController; room: ChannelRoom; userId: string; disabled: boolean; report?: ClosedFormOutcome;
  /** Closes the person's card once the removal has begun; a failure is then reported to the page. The card names the
      person and the rooms they are in now, so its action names the room it is about instead. */
  onLeave?(): void;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction(true, undefined, report);
  const member = memberName(userId, userProfile(channel.state, channel.profiles, userId)?.name, true);
  return <div className="c3-room-member">
    <div className="c3-room-member-action">
      {!onLeave && <span>{member}</span>}
      <ChannelInlineConfirm size={onLeave ? "compact" : "dense"} quiet={!!onLeave}
        label={onLeave ? t("room.settings.revokeAccessTo", { room: room.name }) : t("room.settings.revokeAccess")} confirmLabel={t("room.settings.revokeAccess")}
        question={t("room.settings.confirmRevokeAccess", { member, room: room.name })}
        busy={channel.pending.has(`revoke:${room.id}:${userId}`)} disabled={disabled}
        onConfirm={() => {
          void run(() => channel.revokeRoomAccess(room.id, userId), undefined, { target: `${room.name} · ${member}` });
          onLeave?.();
        }} />
    </div>
    <ChannelSettingsError error={error} showHelp={false} />
    {error && <ChannelDiagnosisHelp diagnosis={{ topic: "manageRoom" }} />}
  </div>;
}
