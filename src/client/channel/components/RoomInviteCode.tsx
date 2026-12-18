import { useState } from "react";
import { useCopy } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { ChannelController } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { InvitationValue } from "./InvitationValue";

/** The room's six-digit code, which Join a room on the home takes in place of the link. The channel works it out
 *  from the room's way in whenever it is asked; the card asks only when its owner shows it, so opening the card or
 *  its picture requests nothing. */
export function RoomInviteCode({ channel, roomId, requirePassword }: {
  channel: Pick<ChannelController, "issueRoomCode" | "pending">; roomId: string; requirePassword: boolean;
}) {
  const { t } = useCopy();
  const owner = JSON.stringify([roomId, requirePassword]);
  const { error, run } = useSettingsAction(true, owner);
  // A code shown for another room, or for the room before it asked for a password, is not this one.
  const [shown, setShown] = useState<{ owner: string; code: string }>();
  const code = shown?.owner === owner ? shown.code : undefined;
  const show = () => { void run(() => channel.issueRoomCode(roomId, requirePassword), value => setShown({ owner, code: value })); };
  return <InvitationValue className="c3-room-code" label={t(requirePassword ? "invite.room.passwordCode" : "invite.room.code")} glyph="door" value={code}
    text={code && `${code.slice(0, 3)} ${code.slice(3)}`} placeholder="--- ---" copyLabel={t("invite.room.copyCode")}
    reveal={{ label: t("invite.room.showCode"), busy: channel.pending.has(`issue-room-code:${roomId}`), run: show }}>
    <ChannelSettingsError error={error} />
  </InvitationValue>;
}
