import { Btn } from "../../components/living/primitives";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import { memberName } from "../../channel/member-name";
import { goneShareText, roomSessionViewing, shareTitle, shareTitleKey, type shareTitles, viewingAppearance } from "../../channel/presentation";
import { actionPending, type ChannelController, type SourceTarget } from "../../channel/types";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import type { RoomSources } from "./use-room-sources";
import type { SourceActions } from "./use-source-actions";
import "./other-activities.css";

/** What this viewer still shares or watches away from the stage: in other rooms, behind the chat, or captured by the
    App after this page no longer holds it. From here the viewer returns to each one or ends it. */
export function OtherActivities({ channel, dockTargets, sources, actions, roomId, titles, nameOfRoom, onShowSource }: {
  channel: ChannelController;
  dockTargets?: readonly SourceTarget[];
  sources: RoomSources;
  actions: SourceActions;
  roomId: string;
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
  onShowSource(roomId: string, focusedId: string | null): void;
}) {
  const { t, lang } = useCopy();
  const { state } = channel;
  const { mine, ownsWatch, confirmedWatches } = sources;
  const { sourceAction, watchAction, pictureFailure, attemptPicture, stopScreen, stopWatch, closeWaiting } = actions;
  const busy = (action: string, id?: string) => actionPending(channel.pending, action, id);
  // A registering writer may not have projected read access yet. Keep Stop local to the held track.
  const retainedShares: { id: string; roomId: string; roomName: string; title: string; roomAway?: boolean }[] = [...channel.nativeShares ?? []];
  for (const share of channel.recoveringShares ?? []) {
    if (share.roomId === roomId && dockTargets?.some(target => target.kind === "screen" && target.id === share.id)) continue;
    retainedShares.push({ id: share.id, roomId: share.roomId, roomName: nameOfRoom(share.roomId), roomAway: true,
      title: titles.get(shareTitleKey("screen", share.id))!.text });
  }
  const offStage = retainedShares.filter(share => !mine.some(screen => screen.id === share.id && !screen.returning));
  const otherScreens = sources.otherScreens.filter(source => !offStage.some(share => share.id === source.id));
  const endedShares = channel.endedShareRooms, endedVoices = channel.endedVoiceRooms;
  // The room itself says so while it is on screen.
  const endedRooms = [...new Set([...endedShares ?? [], ...endedVoices ?? []])].filter(id => id !== roomId);
  if (!otherScreens.length && !offStage.length && !endedRooms.length) return null;
  const returnTo = (id: string, name: string, focusedId: string | null) => <Btn movesAway icon="arrowLeft" quiet size="dense"
    title={{ text: t("channel.previewPage.returnToRoom", { value: name }) }} cap={{ text: t("channel.previewPage.return") }}
    onClick={() => onShowSource(id, focusedId)} />;
  return <div className="c3-other-activities" aria-label={t("channel.previewPage.ongoingScreens")}>
    {offStage.map(share => <div key={share.id} className="c3-other-activity" data-source-id={share.id}>
      <Glyph name="cast" size={17} />
      <div className="c3-activity-description">{share.roomAway && <small>{t("screen.waitingForRoom")}</small>}<strong>{share.title}</strong><span className="c3-activity-room">{share.roomName}</span></div>
      <Btn movesAway icon="stop" size="dense" tone="danger" title={{ text: t("channel.previewPage.stopSharingSource", { title: share.title }) }} cap="host.stop"
        busy={busy("stop", share.id)} disabled={busy("stop", share.id)} onClick={() => stopScreen(share.roomId, share.id)} />
    </div>)}
    {endedRooms.map(id => <div key={id} className="c3-other-activity"><Glyph name="couch" size={17} />
      <div className="c3-activity-description">
        <small>{joinCompleteSentences(lang, [endedShares?.has(id) && t("room.offline.shareEnded"), endedVoices?.has(id) && t("room.offline.voiceEnded")])}</small>
        <strong>{nameOfRoom(id)}</strong></div>
      <span className="lr-notice-actions">
        {returnTo(id, nameOfRoom(id), null)}
        <Btn movesAway icon="x" quiet size="dense" title="notice.dismiss" textTooltip onClick={() => channel.dismissEnded?.(id)} />
      </span>
    </div>)}
    {otherScreens.map(source => {
      const watch = "playback" in source;
      const ended = !("source" in source);
      const owned = watch ? ownsWatch(source.id) : channel.ownedScreens.has(source.id);
      const requestingScreen = !watch && !ended && !owned && !state?.subscriptions.includes(source.id) && !channel.waitingWatchPages?.has(source.id);
      const title = ended ? source.title : titles.get(shareTitleKey(watch ? "watch" : "screen", source.id))?.text
        ?? shareTitle(source, memberName(source.userId, state?.users.find(user => user.id === source.userId)?.name), t);
      const roomName = nameOfRoom(source.roomId);
      const viewing = !ended && !owned ? roomSessionViewing(watch ? [] : [source], watch ? confirmedWatches.filter(activity => activity.id === source.id) : [], state?.subscriptions ?? [], channel) : undefined;
      const appearance = viewingAppearance[viewing ?? "preparing"];
      const failure = watch ? sourceAction.errors.get(`watch:${source.id}`)?.code : pictureFailure(source.id);
      return <div key={source.id} className="c3-other-activity" data-source-id={source.id}><Glyph name={owned ? "cast" : ended ? "eye" : appearance.icon} size={17} />
        <div className="c3-activity-description">
          {ended ? <><small>{goneShareText(source, t)}</small>{source.roomAway && <strong>{title}</strong>}</>
            : <><small>{owned ? t("channel.previewPage.stillSharing") : viewing === "active" ? t("channel.previewPage.stillWatching") : t(appearance.label)}</small><strong>{title}</strong></>}
          <span className="c3-activity-room">{roomName}</span>
          {failure && <ChannelSettingsError error={failure} />}</div>
        <span className="lr-notice-actions">
          {returnTo(source.roomId, source.roomId === roomId ? title : roomName, source.id)}
          {requestingScreen ? <Btn movesAway icon="x" quiet size="dense" title="common.cancel" cap="common.cancel"
            busy={channel.screenUnwatchPending?.(source.id)} disabled={channel.screenUnwatchPending?.(source.id)}
            onClick={() => attemptPicture(source.id, () => channel.unwatch(source.id))} />
          : ended && !source.recovering ? <Btn movesAway icon="x" quiet size="dense" title="notice.dismiss" textTooltip
            onClick={() => closeWaiting(source)} />
          : <Btn movesAway icon={owned ? "stop" : "eyeOff"} quiet={!owned} size="dense" tone={owned ? "danger" : undefined}
            title={{ text: owned ? t("screen.stopSharing", { title }) : t("screen.stopWatching", { title }) }}
            cap={owned ? "host.stop" : "screen.stopWatching.short"}
            busy={busy(owned ? "stop" : "watch", source.id)} disabled={busy(owned ? "stop" : "watch", source.id)}
            onClick={() => ended ? closeWaiting(source) : watch
              ? owned ? stopWatch(source.roomId, source.id) : watchAction(source.id, () => channel.leaveWatch(source.id))
              : owned ? stopScreen(source.roomId, source.id) : attemptPicture(source.id, () => channel.unwatch(source.id))} />}
        </span>
      </div>;
    })}
  </div>;
}
