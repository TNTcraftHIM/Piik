import { obsWaiting } from "../../channel/components/ChannelExternalInput";
import { ChannelStage, type ChannelStageProps, type WatchStageSource } from "../../channel/components/ChannelStage";
import { ShareTools } from "../../channel/components/ChannelShareControl";
import { ShareStatus } from "../../channel/components/ShareWait";
import type { useWatchSourceDialog } from "../../channel/components/use-watch-source-dialog";
import { screenAudience, screenDeliveryStatus, screenTitle, shareTitle, shareTitleKey, type shareTitles, userProfile, watchAudience } from "../../channel/presentation";
import { can, readableRoom, viewSourceKey, type ChannelRoom, type WatchMode } from "../../channel/protocol";
import { actionPending, type ChannelController, type SourceTarget } from "../../channel/types";
import { useConnectApp } from "../../channel/use-connect-app";
import { canWatchInBrowser, originalWatchURL } from "../../channel/watch-embed-source";
import type { SourceSound } from "../../channel/source-following";
import { peerWatchUnavailable } from "../../channel/watch-media";
import { useCopy } from "../../ui/copy";
import { watchStartAction } from "../../ui/error-presentation";
import { standsTiled, type RoomSources } from "./use-room-sources";
import type { SourceActions } from "./use-source-actions";
import type { RemoteDecisions } from "./use-remote-decisions";
import "./room-stage.css";

/** The selected room's stage: its screens and watches with this viewer's state and actions on each, and the waiting
    tiles of sources that ended. What the stage needs from the rest of the workspace comes in as its callbacks. */
export function RoomStage({ channel, sources, actions, remoteDecisions, roomId, rooms, titles, nameOfRoom, nameOfUser, connected, preparations,
  onShowSource, onWatchSource, onManageRelay, onAppWatch, ...stage }: Pick<ChannelStageProps, "companion" | "offersHome" | "theaterControls"
  | "onPlaybackSettings" | "onOpenConnections"> & {
  channel: ChannelController;
  sources: RoomSources;
  actions: SourceActions;
  remoteDecisions: RemoteDecisions;
  roomId: string;
  rooms: ChannelRoom[];
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
  nameOfUser(id: string): string;
  connected: boolean;
  /** This viewer may connect the App for a picture the browser cannot show. */
  /** This viewer's shares between the system's picker and their first picture. */
  preparations: { id: string; phase: "picker" | "preparing"; onCancel(): void }[];
  onShowSource(roomId: string, focusedId: string | null): void;
  onWatchSource: ReturnType<typeof useWatchSourceDialog>["openWatchSource"];
  onManageRelay(roomId: string): void;
  onAppWatch(id: string): void;
}) {
  const { t } = useCopy();
  const connectApp = useConnectApp(channel);
  const { state, self, sessionId, pending, streams } = channel;
  const { screens, activeScreens, visibleScreens, screenStages, confirmedWatches, pendingWatches, ownsWatch, activeWatches,
    stageWatches, waitingSources, stageRoom, focusedScreen, theaterId, setTheater, obsWaits, setSourceView } = sources;
  const { sourceAction, watchAction, pictureFailure, clearPictureFailure, attemptPicture, shareAction, stopScreen, stopWatch, closeWaiting } = actions;
  const busy = (action: string, id?: string) => actionPending(pending, action, id);
  const screenTitleFor = (id: string) => titles.get(shareTitleKey("screen", id))?.text;
  /** Opens a picture into the layout in use: beside the tiles while two or more stand equal, else in the main area. */
  const openPicture = (id: string) => {
    const stage = [...preparations, ...obsWaits.map(({ target }) => target), ...visibleScreens];
    onShowSource(roomId, standsTiled(stage, focusedScreen) ? null : id);
  };
  /** Your own share's tools on its row and the line under it, both bound to the room's action for that share. */
  const ownShare = (origin: string, target: SourceTarget, title: string,
    disabled = !connected || !rooms.find(room => room.id === origin)?.available) => {
    const action = shareAction(origin, target);
    return {
      shareControls: (marks: HTMLElement | null) => <ShareTools marks={marks} channel={channel} roomId={origin} target={target} title={title} disabled={disabled}
        action={action} screenTitleFor={screenTitleFor}
        onWatch={(next, onOtherSources) => onWatchSource(origin, next, onOtherSources)} />,
      shareStatus: <ShareStatus channel={channel} roomId={origin} target={target} action={action} />,
    };
  };
  const watchSources: WatchStageSource[] = stageWatches.map(activity => {
    const fallback = shareTitle(activity, nameOfUser(activity.userId), t);
    const displayTitle = titles.get(shareTitleKey("watch", activity.id)) ?? { text: fallback, base: fallback };
    const title = displayTitle.text;
    const target = { kind: "watch", id: activity.id } as const;
    const player = channel.watchPlayers.get(activity.id);
    const browserSource = canWatchInBrowser(activity.source, player);
    const originalPage = originalWatchURL(activity.source);
    const owned = ownsWatch(activity.id);
    const readmitting = pendingWatches.some(value => value.id === activity.id);
    const confirmed = confirmedWatches.find(value => value.id === activity.id);
    const subscription = state?.watchSubscriptions.find(value => value.id === activity.id);
    const available = !readmitting && !confirmed?.returning && connected && !!rooms.find(room => room.id === activity.roomId)?.available;
    const join = (mode?: WatchMode) => {
      openPicture(activity.id);
      watchAction(activity.id, watchStartAction(() => channel.joinWatch(activity.id, mode)));
    };
    return {
      kind: "watch", id: activity.id, roomId: activity.roomId, predecessor: activity.predecessor, pictureAdmitted: !!readableRoom(rooms, activity.roomId), userId: activity.userId, name: nameOfUser(activity.userId), title, displayTitle,
      website: activity.source.kind === "website", addressed: activity.source.kind === "media" || !!(activity.source.url || activity.source.mediaUrl), originalPageAvailable: !!originalPage && activity.playback.timeline === "media" && (!channel.appConnected || channel.pagePlayer), onFocusWindow: () => channel.focusWatch(activity.id),
      originalPageUnavailable: originalPage && activity.source.kind === "website" && activity.playback.timeline === "media" && channel.appConnected && !channel.pagePlayer
        ? t("watch.pageUnsupported") : undefined,
      browserSource,
      onAppWatch: originalPage && !owned && activity.playback.timeline !== "program" && activity.source.kind === "website" && channel.pagePlayer ? () => {
        openPicture(activity.id);
        onAppWatch(activity.id);
      } : undefined,
      roomName: nameOfRoom(activity.roomId), avatar: userProfile(state, channel.profiles, activity.userId)?.avatar ?? undefined,
      interaction: channel.interactionsByRoom.get(activity.roomId) ?? null,
      reactions: channel.sourceReactions.get(viewSourceKey(target)),
      owned, awaitingSource: confirmed?.returning || channel.waitingWatchPages?.has(activity.id), subscribed: !!subscription || !!channel.waitingWatchPages?.has(activity.id), audience: state && confirmed ? watchAudience(state, confirmed, channel.profiles, channel) : [],
      receiving: !owned ? { peerAvailable: !!confirmed?.byteSource, peerUnavailable: peerWatchUnavailable(confirmed?.byteSource?.format),
        failed: !!player?.error, mode: player?.mode ?? subscription?.mode ?? "direct",
        fellBack: player?.mode === "peer" && player.fallbackFrom === "direct",
        connecting: player?.mode === "peer" && state?.watchBytes.some(plan => plan.roomId === activity.roomId
          && plan.activityId === activity.id && plan.receiving && plan.upstream === null),
        browserSource, pending: busy("watch-video", activity.id), disabled: !connected,
        onPeer: () => join("peer"),
        onDirect: () => join("direct"),
        onStay: channel.watchSwitching(activity.id) ? () => channel.cancelWatchPage(activity.id) : undefined } : undefined,
      ...owned && ownShare(activity.roomId, target, title, !available),
      actionFailure: sourceAction.errors.get(`watch:${activity.id}`)?.code, clearActionFailure: () => sourceAction.clearError(`watch:${activity.id}`),
      hidden: activity.roomId !== roomId || (stageRoom === null && activeWatches.includes(activity)),
      paused: activity.playback.paused, buffering: activity.playback.paused && activity.playback.buffering, player, available,
      pending: busy("watch", activity.id) || busy("watch-video", activity.id) || busy("stop", activity.id),
      retryPending: busy("watch-retry", activity.id), stopPending: busy("stop", activity.id),
      leaving: busy("watch", activity.id),
      onJoin: () => join(),
      onLeave: () => watchAction(activity.id, () => channel.leaveWatch(activity.id)), onStop: () => stopWatch(activity.roomId, activity.id),
      onResume: () => channel.resumeWatch(activity.id), onPlayback: patch => channel.setWatchPlayback(activity.id, patch),
    };
  });
  const availableScreens = screens.filter(value => value.roomId === roomId && !activeScreens.includes(value));
  const displayedSources = new Set([...visibleScreens, ...availableScreens].map(source => source.id));
  return <ChannelStage {...stage} selectedRoomId={roomId}
    sources={[...preparations.map(({ id, phase, onCancel }) => {
    const name = nameOfUser(self!.id), title = t("screen.personPicture", { name });
    return {
      kind: "waiting" as const, id, roomId, userId: self!.id, name, title, displayTitle: { text: title, base: title, ofPerson: true },
      avatar: userProfile(state, channel.profiles, self!.id)?.avatar ?? undefined, roomName: nameOfRoom(roomId), preparing: phase, onClose: onCancel,
    };
  }), ...obsWaits.map(({ target, input }) => ({
    kind: "screen" as const, id: target.id, roomId, userId: self!.id, name: nameOfUser(self!.id), source: { kind: "screen", name: "OBS" }, title: null,
    avatar: userProfile(state, channel.profiles, self!.id)?.avatar ?? undefined, roomName: nameOfRoom(roomId),
    owned: true, localSource: false, subscribed: false, paused: false, audience: [], available: true, unpublished: true, obs: input,
    ...ownShare(roomId, target, "OBS"),
    pending: busy("stop", target.id),
  })), ...[...activeScreens, ...availableScreens].map(publication => ({
    kind: "screen" as const, id: publication.id, roomId: publication.roomId, predecessor: publication.predecessor, pictureAdmitted: !!readableRoom(rooms, publication.roomId), userId: publication.userId, name: nameOfUser(publication.userId),
    hidden: !displayedSources.has(publication.id),
    source: publication.source, title: screenTitleFor(publication.id) ?? publication.title,
    displayTitle: titles.get(shareTitleKey("screen", publication.id)),
    avatar: userProfile(state, channel.profiles, publication.userId)?.avatar ?? undefined,
    // The App's own attempts to reach a viewer describe the share only while this person sends it.
    audience: state ? screenAudience(state, publication, channel.profiles,
      channel.ownedScreens.has(publication.id) ? channel.nativePreparation : undefined, channel) : [],
    roomName: nameOfRoom(publication.roomId), owned: channel.ownedScreens.has(publication.id), localSource: channel.localScreens.has(publication.id),
    ...channel.ownedScreens.has(publication.id) && ownShare(publication.roomId, { kind: "screen", id: publication.id }, screenTitleFor(publication.id) ?? screenTitle(publication, nameOfUser(publication.userId), t)),
    paused: publication.paused, pausePending: publication.sessionId !== sessionId && busy("pause", publication.id),
    pauseAvailable: publication.sessionId === sessionId || connected,
    ...screenDeliveryStatus(publication, sessionId),
    pictureFailure: pictureFailure(publication.id), clearPictureFailure: () => clearPictureFailure(publication.id),
    obs: obsWaiting(channel.ownedScreens.has(publication.id) ? channel.externalInput(publication.roomId, { kind: "screen", id: publication.id }) : undefined),
    playbackError: channel.screenPlaybackError(publication.id),
    sound: channel.sourceSound(publication.id), onSound: (sound: SourceSound) => channel.setSourceSound(publication.id, sound),
    deliveryScope: JSON.stringify([roomId, sessionId, publication.sessionId,
      rooms.find(value => value.id === publication.roomId)?.delivery?.bindingId]),
    stage: screenStages.get(publication.id),
    onConnectApp: rooms.some(value => value.id === publication.roomId && value.available &&
      can(value, "read") && !value.serviceRelay?.required.includes("screen"))
      ? connectApp : undefined,
    onOpenRoomRelaySettings: (() => {
      const sourceRoom = rooms.find(value => value.id === publication.roomId);
      return sourceRoom && can(sourceRoom, "manage") && can(sourceRoom, "read") && sourceRoom.available && sourceRoom.serviceRelay?.available && !sourceRoom.serviceRelay.enabled
        ? () => onManageRelay(sourceRoom.id) : undefined;
    })(),
    available: !publication.returning && !!rooms.find(value => value.id === publication.roomId)?.available,
    subscribed: !!state?.subscriptions.includes(publication.id) || !!channel.waitingWatchPages?.has(publication.id),
    stream: streams.get(publication.id) ?? channel.recoveringShares?.find(share => share.id === publication.id)?.stream, inputs: channel.screenInputs.get(publication.id),
    interaction: channel.interactionsByRoom.get(publication.roomId) ?? null,
    reactions: channel.sourceReactions.get(viewSourceKey({ kind: "screen", id: publication.id })),
    input: channel.inputChannels.get(publication.id),
    remoteControl: (() => {
      const remote = channel.remoteControls.get(publication.id);
      return remote && { ...remote, requests: remote.requests.map(request => ({ ...request,
        name: nameOfUser(state?.sessions.find(session => session.id === request.peerId)?.userId ?? request.peerId) })),
        decisions: remoteDecisions.forPublication(publication.id) };
    })(),
    unwatchPending: channel.screenUnwatchPending?.(publication.id),
    pending: busy(channel.ownedScreens.has(publication.id) ? "stop" : "watch", publication.id) || busy("retry-picture", publication.id),
  })), ...watchSources, ...waitingSources.map(source => ({ ...source, roomName: nameOfRoom(source.roomId), hidden: !visibleScreens.includes(source), onClose: () => closeWaiting(source) }))]} focusedId={focusedScreen} onFocus={id => setSourceView({ roomId, focusedId: id })}
    theaterId={theaterId} onTheater={setTheater} canSubscribe={connected}
    onWatch={id => { openPicture(id); attemptPicture(id, watchStartAction(() => channel.watch(id))); }} onUnwatch={id => attemptPicture(id, () => channel.unwatch(id))}
    onRetryPicture={id => attemptPicture(id, () => channel.retryPicture(id))}
    onPause={(id, paused) => {
      const target = { kind: "screen", id } as const;
      shareAction(roomId, target).run(target, () => channel.setScreenPaused(id, paused));
    }}
    onStop={id => { void stopScreen(roomId, id); }} onPresentation={channel.screenPresentation}
    onInputPolicy={channel.inputPolicy} onInputSimultaneous={channel.inputSimultaneous} onInputShortcut={channel.inputShortcut} />;
}
