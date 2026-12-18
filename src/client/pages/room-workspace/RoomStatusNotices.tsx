import { useEffect, useState } from "react";
import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import { GuideLink } from "../../components/GuideLink";
import { Btn, Notice } from "../../components/living/primitives";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import { browserRoomStorage } from "../../channel/browser-hosting";
import { offlineRoomStatus, requiredForwarding } from "../../channel/presentation";
import type { ChannelRoom } from "../../channel/protocol";
import type { ChannelController } from "../../channel/types";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { diagnoseChannelFact } from "../../ui/diagnosis";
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
  const requiredKinds = requiredForwarding(room, lang, t);
  const openFailure = room && channel.roomOpenFailures.get(room.id);
  const roomOpenFailure = openFailure ? diagnoseChannelFact({ area: "roomOpen", failure: openFailure }) : null;
  return <>
    {connected && room?.available && !hasPeerTransport() && !mediaNoticeDismissed &&
      <Notice bar tone="off" icon="signal" onDismiss={() => dismissMediaNotice(true)} action={<GuideLink topic="webrtcBlocked" />}>
        <span className="lr-notice-message">{t("channel.mediaUnavailable")}</span>
      </Notice>}
    {channel.hostingRestoreFailure && dismissedRestoreFailure !== channel.hostingRestoreFailure
      && !(room && !room.available && channel.pending.has(`reopen:${room.id}`)) && <Notice bar tone="bad" icon="alert" role="group"
      onDismiss={() => setDismissedRestoreFailure(channel.hostingRestoreFailure ?? null)}>
      <div className="lr-notice-message"><strong>{t("room.hosting.restoreFailed")}</strong><ChannelSettingsError error={channel.hostingRestoreFailure} /></div>
    </Notice>}
    {requiredKinds && room?.serviceRelay && (!room.serviceRelay.enabled || !room.serviceRelay.available) && <Notice bar tone="warn" icon="signal"><span className="lr-notice-message">{t(room.serviceRelay.enabled ? "room.transit.offline" : "room.transit.declined", { kinds: requiredKinds })}</span></Notice>}
    {room && !room.available && channel.pending.has(`reopen:${room.id}`) ? <Notice bar tone="busy" icon="loader">
      <span className="lr-notice-message">{t("room.entry.opening")}</span></Notice>
      : room && !room.available && roomOpenFailure ? <Notice bar tone="bad" icon="alert" action={<ChannelDiagnosisHelp diagnosis={roomOpenFailure} />}>
      <span className="lr-notice-message">{joinCompleteSentences(lang, [t(roomOpenFailure.message), roomOpenFailure.next && t(roomOpenFailure.next)])}</span></Notice>
      : room && !room.available && <OfflineRoomNotice
        key={JSON.stringify([channel.state?.channel.id, channel.self?.id, channel.sessionId, room.id, connected])}
        channel={channel} room={room} connected={connected} />}
  </>;
}

function OfflineRoomNotice({ channel, room, connected }: { channel: ChannelController; room: ChannelRoom; connected: boolean }) {
  const { t } = useCopy();
  const { message, localHost } = offlineRoomStatus(channel, room);
  const { channelId, userId } = localHost ?? {};
  const checkStorage = connected && !!localHost && typeof indexedDB !== "undefined";
  const [stored, setStored] = useState<boolean>();
  useEffect(() => {
    if (!checkStorage || !channelId || !userId) return;
    // An offline room may have been deliberately stopped. Check its key without opening a writer.
    let current = true;
    void browserRoomStorage(channelId, userId).then(storage => storage.hasRoom(room.id))
      .then(found => { if (current) setStored(found); }, () => { if (current) setStored(false); });
    return () => { current = false; };
  }, [checkStorage, channelId, userId, room.id]);
  const reopen = checkStorage && stored;
  const checking = checkStorage && stored === undefined;
  return <Notice bar tone="off" icon="couch" role={reopen ? "group" : "status"} action={reopen
    ? <Btn icon="refresh" title="room.offline.reopen" cap="room.offline.reopen" size="compact"
      onClick={() => { void channel.reopenRoom(room.id).catch(() => {}); }} />
    : connected && !checking && <GuideLink topic="offline" />}>
    <span className="lr-notice-message">{t(message === "room.offline.owner" && (reopen || checking) ? "room.offline.unavailable" : message)}</span>
  </Notice>;
}
