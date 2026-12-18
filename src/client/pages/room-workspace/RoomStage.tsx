import { useEffect, useReducer } from "react";
import { obsWaiting } from "../../channel/components/ChannelExternalInput";
import { ChannelStage, type ChannelStageProps, type WatchStageSource } from "../../channel/components/ChannelStage";
import { ChannelShareControl, type PublicationActions } from "../../channel/components/ChannelShareControl";
import type { useWatchSourceDialog } from "../../channel/components/WatchSourceDialog";
import { screenAudience, screenDeliveryFailed, shareTitle, shareTitleKey, type shareTitles, userProfile, watchAudience } from "../../channel/presentation";
import { can, viewSourceKey, type ChannelRoom } from "../../channel/protocol";
import { actionPending, sourceActionKey, type ChannelController } from "../../channel/types";
import { canWatchInBrowser, originalWatchURL } from "../../channel/watch-embed-source";
import { needsPeerWatchProbe, peerWatchUnavailable, probeWatchHls } from "../../channel/watch-media";
import { useCopy } from "../../ui/copy";
import { useSurfaceDocument } from "../../ui/panel-window";
import type { RoomSources } from "./use-room-sources";
import type { SourceActions } from "./use-source-actions";
import "./room-stage.css";

/** The selected room's stage: its screens and watches with this viewer's state and actions on each, and the waiting
    tiles of sources that ended. What the stage needs from the rest of the workspace comes in as its callbacks. */
export function RoomStage({ channel, sources, actions, roomId, rooms, titles, nameOfRoom, nameOfUser, connected, offerApp, published,
  onShowSource, onWatchSource, onManageRelay, onAppWatch, ...stage }: Pick<ChannelStageProps, "companion" | "theaterMode"
  | "onPlaybackSettings" | "preparations" | "onOpenConnections"> & {
  channel: ChannelController;
  sources: RoomSources;
  actions: SourceActions;
  roomId: string;
  rooms: ChannelRoom[];
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
  nameOfUser(id: string): string;
  connected: boolean;
  /** This viewer may connect the App for a picture the browser cannot show. */
  offerApp: boolean;
  /** This viewer shares a source of their own in the room. */
  published: boolean;
  onShowSource(roomId: string, focusedId: string | null): void;
  onWatchSource: ReturnType<typeof useWatchSourceDialog>["openWatchSource"];
  onManageRelay(roomId: string): void;
  onAppWatch(id: string): void;
}) {
  const { t } = useCopy();
  const ownerDocument = useSurfaceDocument();
  const { state, self, sessionId, pending, streams } = channel;
  const { screens, activeScreens, visibleScreens, screenStages, confirmedWatches, pendingWatches, ownsWatch, activeWatches,
    stageWatches, waitingSources, stageRoom, focusedScreen, obsWaits, setSourceView } = sources;
  const { sourceAction, watchAction, pictureFailure, clearPictureFailure, attemptPicture, shareStartAction, stopScreen, stopWatch, closeWaiting } = actions;
  const busy = (action: string, id?: string) => actionPending(pending, action, id);
  const screenTitleFor = (id: string) => titles.get(shareTitleKey("screen", id))?.text;
  const [, refreshPeerSupport] = useReducer(value => value + 1, 0);
  const inspectHls = stageWatches.some(activity => activity.sessionId !== sessionId && needsPeerWatchProbe(confirmedWatches.find(value => value.id === activity.id)?.byteSource?.format));
  useEffect(() => {
    if (!inspectHls) return;
    const lifetime = new AbortController();
    const probe = () => {
      void probeWatchHls().then(() => {
        if (!lifetime.signal.aborted) refreshPeerSupport();
      }, () => {
        if (!lifetime.signal.aborted) window.addEventListener("online", probe, { once: true, signal: lifetime.signal });
      });
    };
    probe();
    return () => lifetime.abort();
  }, [inspectHls]);
  const watchSources: WatchStageSource[] = stageWatches.map(activity => {
    const fallback = shareTitle(activity, t);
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
    const available = !readmitting && connected && !!rooms.find(room => room.id === activity.roomId)?.available;
    return {
      kind: "watch", id: activity.id, roomId: activity.roomId, predecessor: confirmed?.predecessor, pictureAdmitted: rooms.some(room => room.id === activity.roomId && can(room, "read")), userId: activity.userId, name: nameOfUser(activity.userId), title, displayTitle,
      website: activity.source.kind === "website", originalPageAvailable: !!originalPage && activity.playback.timeline === "media" && (!channel.appConnected || channel.pagePlayer), onFocusWindow: () => channel.focusWatch(activity.id),
      originalPageUnavailable: originalPage && activity.source.kind === "website" && activity.playback.timeline === "media" && channel.appConnected && !channel.pagePlayer
        ? t("watch.pageUnsupported") : undefined,
      browserSource,
      onAppWatch: originalPage && !owned && activity.playback.timeline !== "program" && activity.source.kind === "website" && channel.appConnected && channel.pagePlayer ? () => {
        onShowSource(activity.roomId, activity.id);
        onAppWatch(activity.id);
      } : undefined,
      roomName: nameOfRoom(activity.roomId), avatar: userProfile(state, channel.profiles, activity.userId)?.avatar ?? undefined,
      interaction: channel.interactionsByRoom.get(activity.roomId) ?? null,
      reactions: channel.sourceReactions.get(viewSourceKey(target)),
      owned, awaitingSource: channel.waitingWatchPages?.has(activity.id), subscribed: !!subscription || !!channel.waitingWatchPages?.has(activity.id), audience: state && confirmed ? watchAudience(state, confirmed, channel.profiles, channel) : [],
      receiving: !owned ? { peerAvailable: !!confirmed?.byteSource, peerUnavailable: peerWatchUnavailable(confirmed?.byteSource?.format),
        failed: !!player?.error, mode: player?.mode ?? subscription?.mode ?? "direct",
        fellBack: player?.mode === "peer" && player.fallbackFrom === "direct",
        connecting: player?.mode === "peer" && state?.watchBytes.some(plan => plan.roomId === activity.roomId
          && plan.activityId === activity.id && plan.receiving && plan.upstream === null),
        browserSource, pending: busy("watch-video", activity.id), disabled: !connected,
        onPeer: () => { onShowSource(activity.roomId, activity.id); watchAction(activity.id, () => channel.joinWatch(activity.id, "peer")); },
        onDirect: () => { onShowSource(activity.roomId, activity.id); watchAction(activity.id, () => channel.joinWatch(activity.id, "direct")); } } : undefined,
      shareControls: owned && <ChannelShareControl channel={channel} roomId={activity.roomId} target={target} title={title}
        onWatch={(target, onOtherSources, restoreFocus) => onWatchSource(activity.roomId, target, onOtherSources, restoreFocus)} compact disabled={!available}
        startAction={shareStartAction(activity.roomId, target)} screenTitleFor={screenTitleFor} />,
      actionFailure: sourceAction.errors.get(`watch:${activity.id}`)?.code, clearActionFailure: () => sourceAction.clearError(`watch:${activity.id}`),
      hidden: activity.roomId !== roomId || (stageRoom === null && activeWatches.includes(activity)),
      paused: activity.playback.paused, player, available,
      pending: busy("watch", activity.id) || busy("watch-video", activity.id) || busy("stop", activity.id),
      retryPending: busy("watch-retry", activity.id), stopPending: busy("stop", activity.id),
      leaving: busy("watch", activity.id),
      onJoin: () => { onShowSource(activity.roomId, activity.id); watchAction(activity.id, () => channel.joinWatch(activity.id)); },
      onLeave: () => watchAction(activity.id, () => channel.leaveWatch(activity.id)), onStop: () => stopWatch(activity.roomId, activity.id),
      onResume: () => channel.resumeWatch(activity.id), onPlayback: patch => channel.setWatchPlayback(activity.id, patch),
    };
  });
  const availableScreens = screens.filter(value => value.roomId === roomId && !activeScreens.includes(value));
  const displayedSources = new Set([...visibleScreens, ...availableScreens].map(source => source.id));
  return <ChannelStage {...stage} hasPublishedShare={published} selectedRoomId={roomId} sources={[...obsWaits.map(({ target, input }) => ({
    kind: "screen" as const, id: target.id, roomId, userId: self!.id, name: nameOfUser(self!.id), source: { kind: "screen", name: "OBS" }, title: null,
    avatar: userProfile(state, channel.profiles, self!.id)?.avatar ?? undefined, roomName: nameOfRoom(roomId),
    owned: true, localSource: false, subscribed: false, paused: false, audience: [], available: true, unpublished: true, obs: input,
    shareControls: (publicationActions: PublicationActions, compactCaption: boolean) => <ChannelShareControl channel={channel} publicationActions={publicationActions} compactCaption={compactCaption}
      roomId={roomId} target={target} title="OBS" onWatch={(next, onOtherSources) => onWatchSource(roomId, next, onOtherSources)}
      compact disabled={!connected || !rooms.find(room => room.id === roomId)?.available} startAction={shareStartAction(roomId, target)} screenTitleFor={screenTitleFor} />,
    pending: busy("stop", target.id),
  })), ...[...activeScreens, ...availableScreens].map(publication => ({
    kind: "screen" as const, id: publication.id, roomId: publication.roomId, predecessor: publication.predecessor, pictureAdmitted: rooms.some(room => room.id === publication.roomId && can(room, "read")), userId: publication.userId, name: nameOfUser(publication.userId),
    hidden: !displayedSources.has(publication.id),
    source: publication.source, title: screenTitleFor(publication.id) ?? publication.title,
    displayTitle: titles.get(shareTitleKey("screen", publication.id)),
    avatar: userProfile(state, channel.profiles, publication.userId)?.avatar ?? undefined,
    audience: state ? screenAudience(state, publication, channel.profiles, channel.nativePreparation) : [],
    roomName: nameOfRoom(publication.roomId), owned: channel.ownedScreens.has(publication.id), localSource: channel.localScreens.has(publication.id),
    shareControls: channel.ownedScreens.has(publication.id) ? (publicationActions: PublicationActions, compactCaption: boolean) => <ChannelShareControl channel={channel} publicationActions={publicationActions} compactCaption={compactCaption}
      roomId={publication.roomId} target={{ kind: "screen", id: publication.id }} title={screenTitleFor(publication.id)}
      onWatch={(target, onOtherSources) => onWatchSource(publication.roomId, target, onOtherSources)}
      compact
      disabled={!connected || !rooms.find(room => room.id === publication.roomId)?.available}
      startAction={shareStartAction(publication.roomId, { kind: "screen", id: publication.id })} screenTitleFor={screenTitleFor} /> : undefined,
    paused: publication.paused, pausePending: publication.sessionId !== sessionId && busy("pause", publication.id),
    pauseAvailable: publication.sessionId === sessionId || connected,
    deliveryFailed: screenDeliveryFailed(publication, sessionId),
    pictureFailure: pictureFailure(publication.id), clearPictureFailure: () => clearPictureFailure(publication.id),
    obs: obsWaiting(channel.ownedScreens.has(publication.id) ? channel.externalInput(publication.roomId, { kind: "screen", id: publication.id }) : undefined),
    playbackError: channel.screenPlaybackError(publication.id),
    roomAdmitted: rooms.some(value => value.id === publication.roomId && can(value, "read")),
    deliveryScope: JSON.stringify([roomId, sessionId, publication.sessionId,
      rooms.find(value => value.id === publication.roomId)?.delivery?.bindingId]),
    stage: screenStages.get(publication.id),
    onConnectApp: offerApp && rooms.some(value => value.id === publication.roomId && value.available &&
      can(value, "read") && !value.serviceRelay?.required.includes("screen"))
      ? () => ownerDocument?.getElementById("c3-connect-app")?.click() : undefined,
    onOpenRoomRelaySettings: (() => {
      const sourceRoom = rooms.find(value => value.id === publication.roomId);
      return sourceRoom && can(sourceRoom, "manage") && can(sourceRoom, "read") && sourceRoom.available && sourceRoom.serviceRelay?.available && !sourceRoom.serviceRelay.enabled
        ? () => onManageRelay(sourceRoom.id) : undefined;
    })(),
    available: rooms.find(value => value.id === publication.roomId)?.available ?? false,
    subscribed: state?.subscriptions.includes(publication.id) ?? false, stream: streams.get(publication.id), inputs: channel.screenInputs.get(publication.id),
    interaction: channel.interactionsByRoom.get(publication.roomId) ?? null,
    reactions: channel.sourceReactions.get(viewSourceKey({ kind: "screen", id: publication.id })),
    input: channel.inputChannels.get(publication.id),
    sourceAudio: (() => {
      const sound = channel.sourceAudio(publication.id);
      return sound && { ...sound, busy: sound.busy || pending.has(sourceActionKey(publication.roomId, { kind: "screen", id: publication.id })),
        onChange: (settings: { level?: number; muted?: boolean }) => channel.setSourceAudio(publication.id, settings) };
    })(),
    sourceMicrophone: (() => {
      const microphone = channel.sourceMicrophone(publication.id);
      return microphone?.available ? { enabled: microphone.enabled, busy: busy("source-microphone", publication.id), canDisable: microphone.canDisable,
        disabled: !connected || pending.has(sourceActionKey(publication.roomId, { kind: "screen", id: publication.id })),
        error: sourceAction.errors.get(`microphone:${publication.id}`)?.code,
        onEnabled: (enabled: boolean) => { void sourceAction.run(`microphone:${publication.id}`, () => channel.setSourceMicrophone(publication.id, { enabled })); } } : undefined;
    })(),
    remoteControl: (() => {
      const remote = channel.remoteControls.get(publication.id);
      return remote && { ...remote, requests: remote.requests.map(request => ({ ...request,
        name: nameOfUser(state?.sessions.find(session => session.id === request.peerId)?.userId ?? request.peerId) })) };
    })(),
    unwatchPending: channel.screenUnwatchPending?.(publication.id),
    pending: busy(channel.ownedScreens.has(publication.id) ? "stop" : "watch", publication.id) || busy("retry-picture", publication.id),
  })), ...watchSources, ...waitingSources.map(source => ({ ...source, hidden: source.roomId !== stageRoom, onClose: () => closeWaiting(source.id) }))]} focusedId={focusedScreen} onFocus={id => setSourceView({ roomId, focusedId: id })} canSubscribe={connected}
    onWatch={id => { onShowSource(roomId, id); attemptPicture(id, () => channel.watch(id)); }} onUnwatch={id => attemptPicture(id, () => channel.unwatch(id))}
    onRetryPicture={id => attemptPicture(id, () => channel.retryPicture(id))}
    onPause={channel.setScreenPaused}
    onStop={id => { void stopScreen(roomId, id); }} onPresentation={channel.screenPresentation}
    onInputPolicy={channel.inputPolicy} onInputDecide={channel.inputDecide} onInputSimultaneous={channel.inputSimultaneous} onInputShortcut={channel.inputShortcut} />;
}
