import { useEffect, useState } from "react";
import { useCopy } from "../../ui/copy";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { ChannelController } from "../types";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./invitation-link.css";

export function RoomInviteCode({ channel, roomId, requirePassword, canIssue = true }: {
  channel: Pick<ChannelController, "issueRoomCode">; roomId: string; requirePassword: boolean; canIssue?: boolean;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ code: string; expires: number }>();
  const [seconds, setSeconds] = useState(0);
  const clipboard = useClipboardResult(issued?.code);
  useEffect(() => {
    if (!issued) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const left = issued.expires - Date.now();
      if (left <= 0) { setIssued(undefined); return; }
      setSeconds(Math.ceil(left / 1000));
      timer = setTimeout(tick, left % 1000 || 1000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [issued]);
  if (!issued && !canIssue) return null;
  if (!issued) return <div className="c3-invitation-link c3-room-invite-code">
    <ChannelAction icon="link" label={t("invite.room.issueCode")} busy={busy} onClick={() => {
      setBusy(true);
      void run(() => channel.issueRoomCode(roomId, requirePassword), ({ code, validForMs }) => {
        setSeconds(Math.ceil(validForMs / 1000));
        setIssued({ code, expires: Date.now() + validForMs });
      }).finally(() => setBusy(false));
    }} />
    <ChannelSettingsError error={error} />
  </div>;
  const { code } = issued;
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const copied = clipboard.status === "copied", failed = clipboard.status === "failed";
  return <div className="c3-invitation-link c3-room-invite-code">
    <ChannelAction icon={copied ? "check" : failed ? "alert" : "copy"}
      label={copied ? t("common.copied") : t("invite.room.copyCode")}
      onClick={() => Date.now() < issued.expires ? clipboard.copy() : setIssued(undefined)} />
    <input className="c3-input" readOnly dir="ltr" value={code.slice(0, 3) + " " + code.slice(3)}
      aria-label={t("invite.room.code")} onFocus={event => event.currentTarget.select()} />
    <p>{t("invite.room.codeRemaining", { time })}</p>
    <p role="status" aria-atomic="true" className={failed ? undefined : "visually-hidden"}>
      {failed ? t("channel.invitationLink.copyFailed") : copied ? t("common.copied") : null}
    </p>
  </div>;
}
