import { useEffect, useState, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { ChannelController } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { InvitationValue } from "./InvitationValue";

/** The room's six-digit code, which Join a room on the home takes in place of the link. A room has one code, so the
 *  card reads it whenever it opens. */
export function RoomInviteCode({ channel, roomId, requirePassword, action }: {
  channel: Pick<ChannelController, "issueRoomCode">; roomId: string; requirePassword: boolean;
  action?: ReactNode;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction(true, JSON.stringify([roomId, requirePassword]));
  const [code, setCode] = useState<string>();
  useEffect(() => {
    setCode(undefined);
    void run(() => channel.issueRoomCode(roomId, requirePassword), setCode);
  }, [roomId, requirePassword]);
  return <InvitationValue className="c3-room-code" action={action} label={t(requirePassword ? "invite.room.passwordCode" : "invite.room.code")} glyph="door" value={code}
    text={code && `${code.slice(0, 3)} ${code.slice(3)}`} copyLabel={t("invite.room.copyCode")}>
    <ChannelSettingsError error={error} />
  </InvitationValue>;
}
