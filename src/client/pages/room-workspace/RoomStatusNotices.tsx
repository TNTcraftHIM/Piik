import { useEffect, useState } from "react";
import { GuideLink } from "../../components/GuideLink";
import { Btn, Notice } from "../../components/living/primitives";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import { RoomClosureText } from "../../channel/components/RoomClosureText";
import { forwardingWarning, requiredForwarding } from "../../channel/presentation";
import type { ChannelRoom } from "../../channel/protocol";
import type { ChannelController } from "../../channel/types";
import { useRoomClosure } from "../../channel/use-room-closure";
import { useCopy } from "../../ui/copy";
import { hasPeerTransport } from "../../webrtc/availability";

/** Which of the room's lasting states this viewer dismissed. The notice stack moves with the side panel, so the page
    keeps these above it. A hosting failure shows again when another replaces it, or when it clears and recurs. */
export function useStatusDismissals(hostingRestoreFailure: string | undefined) {
  const [mediaNoticeDismissed, dismissMediaNotice] = useState(false);
  const [dismissedRestoreFailure, setDismissedRestoreFailure] = useState<string | null>(null);
  useEffect(() => {
    if (!hostingRestoreFailure) setDismissedRestoreFailure(null);
  }, [hostingRestoreFailure]);
  return { mediaNoticeDismissed, dismissMediaNotice, dismissedRestoreFailure, setDismissedRestoreFailure };
}

export type StatusDismissals = ReturnType<typeof useStatusDismissals>;

const CLOSURE_LOOK = {
  opening: { tone: "busy", icon: "loader" }, unopened: { tone: "bad", icon: "alert" }, offline: { tone: "off", icon: "couch" },
} as const;

/** The room's lasting states in the notice stack: this browser carries no media, its hosted rooms did not reopen,
    the forwarding the room requires is missing, and the room is opening, failed to open or closed. */
export function RoomStatusNotices({ channel, room, connected, dismissals }: {
  channel: ChannelController;
  room: ChannelRoom | undefined;
  connected: boolean;
  dismissals: StatusDismissals;
}) {
  const { t, lang } = useCopy();
  const { mediaNoticeDismissed, dismissMediaNotice, dismissedRestoreFailure, setDismissedRestoreFailure } = dismissals;
  const warning = forwardingWarning(room?.serviceRelay, requiredForwarding(room, lang, t), t);
  const closure = useRoomClosure(channel, room), restoring = channel.pending.has("restore-rooms");
  const restoreFailure = dismissedRestoreFailure !== channel.hostingRestoreFailure
    && (restoring || closure?.state !== "opening") && channel.hostingRestoreFailure;
  // Keep independent room diagnoses and call endings visible even if a directory scan also failed.
  const covered = restoreFailure && room?.creatorId === channel.self?.id && closure
    && !closure.shareEnded && !closure.voiceEnded && (closure.state === "opening"
      || closure.message === "room.offline.owner" || closure.message === "room.offline.unavailable");
  return <>
    {connected && room?.available && !hasPeerTransport() && !mediaNoticeDismissed &&
      <Notice bar tone="off" icon="barsOff" onDismiss={() => dismissMediaNotice(true)} action={<GuideLink topic="webrtcBlocked" />}>
        <span className="lr-notice-message">{t("channel.mediaUnavailable")}</span>
      </Notice>}
    {restoreFailure && <Notice bar tone="bad" icon="alert" role="group"
      action={<Btn icon="refresh" title="common.retry" cap="common.retry" size="compact" disabled={!connected || restoring} busy={restoring}
        onClick={() => void channel.restoreHostedRooms()} />}
      onDismiss={() => setDismissedRestoreFailure(restoreFailure)}>
      <div className="lr-notice-message"><strong>{t("room.hosting.restoreFailed")}</strong><ChannelSettingsError error={restoreFailure} /></div>
    </Notice>}
    {warning && <Notice bar tone="warn" icon="barsOff"><span className="lr-notice-message">{warning}</span></Notice>}
    {room && closure && !covered && <Notice bar {...CLOSURE_LOOK[closure.state]} role={closure.reopen ? "group" : "status"} action={closure.reopen
      ? <Btn icon="refresh" title="room.offline.reopen" cap="room.offline.reopen" size="compact"
        onClick={() => { void channel.reopenRoom(room.id).catch(() => {}); }} />
      : closure.guide && <GuideLink topic={closure.guide} />}>
      <div className="lr-notice-message"><RoomClosureText closure={closure} /></div>
    </Notice>}
  </>;
}
