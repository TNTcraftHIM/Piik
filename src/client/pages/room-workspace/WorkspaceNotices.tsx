import type { ReactNode } from "react";
import { Btn, Notice } from "../../components/living/primitives";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import { WriterWait } from "../../channel/components/WriterWait";
import type { ChannelRoom } from "../../channel/protocol";
import type { ChannelController } from "../../channel/types";
import { shareTitles } from "../../channel/presentation";
import { useCopy } from "../../ui/copy";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { RemoteControlRequestBanner } from "./RemoteControlRequestBanner";
import { RoomStatusNotices, type StatusDismissals } from "./RoomStatusNotices";
import type { SourceActions } from "./use-source-actions";
import type { RoomManagement } from "./use-room-management";
import type { RemoteDecisions } from "./use-remote-decisions";
import "./workspace-notices.css";

/** The head of the room surface on screen. The room's lasting states take a line there; the connection, pending
    remote-control requests on the host's active shares and results of what was just done come and go over the room.
    Each leaves with its condition. */
export function WorkspaceNotices({ channel, room, overview, connected, connection, titles, nameOfRoom, nameOfUser,
  dismissals, stopped, management, remoteDecisions }: {
  channel: ChannelController;
  /** The room on screen. */
  room: ChannelRoom | undefined;
  overview: boolean;
  connected: boolean;
  /** The connection's notice while it is not up. */
  connection: ReactNode;
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
  nameOfUser(id: string): string;
  dismissals: StatusDismissals;
  stopped: SourceActions["stopped"];
  management: RoomManagement;
  remoteDecisions: RemoteDecisions;
}) {
  const { t } = useCopy();
  const { closedOutcome, removal } = management;
  const failure = channelErrorPresentation(channel.error, t);
  return <>
  <div className="c3-room-notices">
    <RoomStatusNotices channel={channel} room={room} connected={connected} dismissals={dismissals} />
  </div>
  <div className="c3-room-notices is-passing">
    {connection}
    {connected && !management.newRoom && channel.state?.channel.hostingMode === "lightweight"
      && (channel.pending.has("create-room") || channel.state.channel.rooms.some(value => value.creatorId === channel.self?.id && !value.available))
      && <WriterWait />}
    <RemoteControlRequestBanner channel={channel} room={room} overview={overview} connected={connected}
      titles={titles} nameOfRoom={nameOfRoom} nameOfUser={nameOfUser} remoteDecisions={remoteDecisions} />
    {Array.from(stopped.errors, ([key, error]) => <Notice key={key} bar tone="bad" icon="alert" role="group" onDismiss={() => stopped.clearError(key)}
      action={<Btn icon="refresh" title="common.retry" cap="common.retry" size="compact" disabled={!connected}
        onClick={error.retry} />}>
      <div className="lr-notice-message"><strong>{t("screen.stopFailed", { title: error.label ?? "" })}</strong><ChannelSettingsError error={error.code} /></div>
    </Notice>)}
    {failure.message && <Notice bar tone="bad" icon="alert" role="group" onDismiss={channel.clearError}>
      <div className="lr-notice-message"><ChannelSettingsError error={channel.error} /></div>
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
  </div>
  </>;
}
