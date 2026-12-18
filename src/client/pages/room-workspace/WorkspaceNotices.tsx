import type { ReactNode } from "react";
import { Btn, Notice } from "../../components/living/primitives";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import type { ChannelRoom } from "../../channel/protocol";
import type { ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { RoomStatusNotices, type StatusDismissals } from "./RoomStatusNotices";
import type { SourceActions } from "./use-source-actions";
import type { RoomManagement } from "./use-room-management";
import "./workspace-notices.css";

/** One stack at the top of the room surface on screen: the connection, the room's lasting states, then results of
    what was just done: a share that failed to stop, the session's error, a closed form's result and a removal whose
    settings are not open. Each state leaves with its condition. */
export function WorkspaceNotices({ channel, rooms, room, connected, connection, dismissals, stopped, management }: {
  channel: ChannelController;
  rooms: readonly ChannelRoom[];
  /** The room on screen. */
  room: ChannelRoom | undefined;
  connected: boolean;
  /** The connection's notice while it is not up. */
  connection: ReactNode;
  dismissals: StatusDismissals;
  stopped: SourceActions["stopped"];
  management: RoomManagement;
}) {
  const { t } = useCopy();
  const { closedOutcome, removal } = management;
  const failure = channelErrorPresentation(channel.error, t);
  // Name the failed room only when it is not the one on screen; a removed room has no name left to show.
  const errorRoomName = channel.errorRoomId && channel.errorRoomId !== room?.id ? rooms.find(value => value.id === channel.errorRoomId)?.name : undefined;
  return <div className="c3-room-notices">
    {connection}
    <RoomStatusNotices channel={channel} room={room} connected={connected} dismissals={dismissals} />
    {Array.from(stopped.errors, ([key, error]) => <Notice key={key} bar tone="bad" icon="alert" role="group" onDismiss={() => stopped.clearError(key)}
      action={<Btn icon="refresh" title="common.retry" cap="common.retry" size="compact" disabled={!connected}
        onClick={error.retry} />}>
      <div className="lr-notice-message"><strong>{t("screen.stopFailed", { title: error.label ?? "" })}</strong><ChannelSettingsError error={error.code} /></div>
    </Notice>)}
    {failure.message && <Notice bar tone="bad" icon="alert" role="group" onDismiss={channel.clearError}>
      <div className="lr-notice-message">{errorRoomName && <strong>{errorRoomName}</strong>}<ChannelSettingsError error={channel.error} /></div>
    </Notice>}
    {closedOutcome && <Notice bar tone={closedOutcome.success ? "live" : "bad"} role={closedOutcome.success ? "status" : "group"}
      icon={closedOutcome.success ? "check" : "alert"} onDismiss={management.dismissClosedOutcome}
      action={closedOutcome.interruption && <Btn icon="couch" title="room.create.reviewResult" cap="room.create.reviewResult" size="compact"
        onClick={() => { management.requestCreation("invite", closedOutcome.interruption); management.dismissClosedOutcome(); }} />}>
      <div className="lr-notice-message"><strong>{closedOutcome.target}</strong>{closedOutcome.success ? <p>{t(closedOutcome.success)}</p> : <ChannelSettingsError error={closedOutcome.code} />}</div>
    </Notice>}
    {removal.error && management.managedSettings?.id !== removal.roomId && <Notice bar tone="bad" icon="alert" role="group" onDismiss={removal.dismiss}>
      <div className="lr-notice-message"><strong>{removal.name}</strong><ChannelSettingsError error={removal.error} /></div>
    </Notice>}
  </div>;
}
