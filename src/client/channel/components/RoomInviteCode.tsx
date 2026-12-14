import { useEffect, useState } from "react";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { roomInviteCode } from "../room-invite-code";
import "./invitation-link.css";

export function RoomInviteCode({ roomId, url }: { roomId: string; url: string }) {
  const { t } = useCopy();
  const [result, setResult] = useState<{ roomId: string; url: string; code?: string }>();
  useEffect(() => {
    let current = true;
    void roomInviteCode(roomId, url).then(code => { if (current) setResult({ roomId, url, code }); });
    return () => { current = false; };
  }, [roomId, url]);
  const code = result?.roomId === roomId && result.url === url ? result.code : undefined;
  const clipboard = useClipboardResult(code);
  if (!code) return null;
  const copied = clipboard.status === "copied", failed = clipboard.status === "failed";
  const action = copied ? t("common.copied") : t("invite.room.copyCode");
  return <div className="c3-invitation-link c3-room-invite-code">
    <Btn icon={copied ? "check" : failed ? "alert" : "copy"} size="compact"
      title={{ text: action }} cap={{ text: action }} onClick={clipboard.copy} />
    <input className="c3-input" readOnly dir="ltr" value={code} aria-label={t("invite.room.code")}
      onFocus={event => event.currentTarget.select()} />
    <p role="status" aria-atomic="true" className={failed ? undefined : "visually-hidden"}>
      {failed ? t("channel.invitationLink.copyFailed") : copied ? t("common.copied") : null}
    </p>
  </div>;
}
