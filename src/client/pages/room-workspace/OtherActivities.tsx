import { Btn } from "../../components/living/primitives";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import { roomSessionViewing, shareTitle, shareTitleKey, type shareTitles, viewingAppearance } from "../../channel/presentation";
import { actionPending, type ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import type { RoomSources } from "./use-room-sources";
import type { SourceActions } from "./use-source-actions";
import "./other-activities.css";

/** What this viewer still shares or watches away from the stage: in other rooms, behind the chat, or captured by the
    App after this page no longer holds it. From here the viewer returns to each one or ends it. */
export function OtherActivities({ channel, sources, actions, roomId, titles, nameOfRoom, onShowSource }: {
  channel: ChannelController;
  sources: RoomSources;
  actions: SourceActions;
  roomId: string;
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
  onShowSource(roomId: string, focusedId: string | null): void;
}) {
  const { t } = useCopy();
  const { state } = channel;
  const { mine, otherScreens, ownsWatch, confirmedWatches } = sources;
  const { sourceAction, watchAction, pictureFailure, attemptPicture, stopScreen, stopWatch, closeWaiting } = actions;
  const busy = (action: string, id?: string) => actionPending(channel.pending, action, id);
  const retainedShares = (channel.nativeShares ?? []).filter(share => !mine.some(screen => screen.id === share.id));
  if (!otherScreens.length && !retainedShares.length) return null;
  return <div className="c3-other-activities" aria-label={t("channel.previewPage.ongoingScreens")}>
    {retainedShares.map(share => <div key={share.id} className="c3-other-activity">
      <Glyph name="cast" size={17} />
      <div className="c3-activity-description"><strong>{share.title}</strong><span className="c3-activity-room">{share.roomName}</span></div>
      <Btn icon="stop" size="dense" tone="danger" title={{ text: t("channel.previewPage.stopSharingSource", { title: share.title }) }} cap="host.stop"
        busy={busy("stop", share.id)} disabled={busy("stop", share.id)} onClick={() => stopScreen(share.roomId, share.id)} />
    </div>)}
    {otherScreens.map(source => {
      const watch = "playback" in source;
      const ended = !("source" in source);
      const owned = watch ? ownsWatch(source.id) : channel.ownedScreens.has(source.id);
      const requestingScreen = !watch && !ended && !owned && !state?.subscriptions.includes(source.id);
      const title = ended ? source.title : titles.get(shareTitleKey(watch ? "watch" : "screen", source.id))?.text ?? shareTitle(source, t);
      // A waiting source keeps the name its room had when the source was last seen, as a recovering room has no row yet.
      const roomName = ended ? source.roomName : nameOfRoom(source.roomId);
      const viewing = !ended && !owned ? roomSessionViewing(watch ? [] : [source], watch ? confirmedWatches.filter(activity => activity.id === source.id) : [], state?.subscriptions ?? [], channel) : undefined;
      const appearance = viewingAppearance[viewing ?? "preparing"];
      const failure = watch ? sourceAction.errors.get(`watch:${source.id}`)?.code : pictureFailure(source.id);
      return <div key={source.id} className="c3-other-activity"><Glyph name={owned ? "cast" : ended ? "eye" : appearance.icon} size={17} />
        <div className="c3-activity-description">
          {ended ? <small>{t(source.recovering ? "screen.waitingForShare" : "screen.namedShareEnded", { name: source.name, title })}</small>
            : <><small>{owned ? t("channel.previewPage.stillSharing") : t(appearance.label)}</small><strong>{title}</strong></>}
          <span className="c3-activity-room">{roomName}</span>
          {failure && <ChannelSettingsError error={failure} />}</div>
        <Btn icon="arrowLeft" quiet size="dense" title={{ text: t("channel.previewPage.returnToRoom", { value: source.roomId === roomId ? title : roomName }) }}
          cap={{ text: t("channel.previewPage.return") }} onClick={() => onShowSource(source.roomId, source.id)} />
        {requestingScreen ? <Btn icon="x" quiet size="dense" title="common.cancel" cap="common.cancel"
          busy={channel.screenUnwatchPending?.(source.id)} disabled={channel.screenUnwatchPending?.(source.id)}
          onClick={() => attemptPicture(source.id, () => channel.unwatch(source.id))} />
        : ended && !source.recovering ? <Btn icon="x" quiet size="dense" title="notice.dismiss" textTooltip
          onClick={() => closeWaiting(source.id)} />
        : <Btn icon={owned ? "stop" : "eyeOff"} quiet={!owned} size="dense" tone={owned ? "danger" : undefined}
          title={{ text: owned ? t("screen.stopSharing", { title }) : t("screen.stopWatching", { title }) }}
          cap={owned ? "host.stop" : "screen.stopWatching.short"}
          busy={busy(owned ? "stop" : "watch", source.id)} disabled={busy(owned ? "stop" : "watch", source.id)}
          onClick={() => ended ? closeWaiting(source.id) : watch
            ? owned ? stopWatch(source.roomId, source.id) : watchAction(source.id, () => channel.leaveWatch(source.id))
            : owned ? stopScreen(source.roomId, source.id) : attemptPicture(source.id, () => channel.unwatch(source.id))} />}
      </div>;
    })}
  </div>;
}
