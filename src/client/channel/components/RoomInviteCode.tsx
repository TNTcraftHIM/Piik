import { useState } from "react";
import { useCopy } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { ChannelController } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { InvitationValue } from "./InvitationValue";

/** The room's six-digit code, which Join a room on the home takes in place of the link. The channel works it out
 *  from the room's way in whenever it is asked; the card asks only when its owner shows it, so opening the card or
 *  its picture requests nothing. The invitation keys it by that way in, so a code never outlives it. */
export function RoomInviteCode({ channel, roomId, requirePassword }: {
  channel: Pick<ChannelController, "issueRoomCode" | "pending">; roomId: string; requirePassword: boolean;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const [code, setCode] = useState<string>();
  const show = () => { void run(() => channel.issueRoomCode(roomId, requirePassword), setCode); };
  return <InvitationValue className="c3-room-code" label={t(requirePassword ? "invite.room.passwordCode" : "invite.room.code")} glyph="door" value={code}
    text={code && `${code.slice(0, 3)} ${code.slice(3)}`} placeholder="--- ---" copyLabel={t("invite.room.copyCode")}
    reveal={{ label: t("invite.room.showCode"), busy: channel.pending.has(`issue-room-code:${roomId}`), run: show }}>
    <ChannelSettingsError error={error} />
  </InvitationValue>;
}
