import { useCallback, useEffect, useRef, useState } from "react";
import { memberName } from "../../channel/member-name";
import { can, type ChannelPublication } from "../../channel/protocol";
import { receivingUdpPreparation, shareTitleKey, shareTitles, stagePeer, userProfile } from "../../channel/presentation";
import type { WaitingStageSource } from "../../channel/components/ChannelStage";
import type { ChannelController } from "../../channel/types";
import type { RoomLayout } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";

/** What the selected room's stage looks at: one of its sources, its chat, or nothing chosen yet. */
export type SourceFocus = { roomId: string; focusedId: string | null } | { roomId: string; chat: true } | null;
type WaitingSource = Omit<WaitingStageSource, "onClose" | "hidden"> & { roomId: string };

/** The sources this viewer has across the site, and which of them the selected room's stage shows.
    A watched source that ends keeps a waiting tile until its successor is joined or the viewer closes it, so this
    remembers the previous snapshot and updates that memory while rendering. Call it above the workspace: React then
    renders the caller again before the workspace renders once for each snapshot. */
export function useRoomSources(channel: ChannelController, selected: string, layout: RoomLayout) {
  const { t } = useCopy();
  const { state, sessionId } = channel;
  const [sourceView, setView] = useState<{
    focus: SourceFocus;
    snapshot: ChannelController["state"]; sessionId: string | null;
    ownedPreviews: ChannelPublication[];
    waitingWatches: ChannelController["waitingWatchPages"];
    waiting: WaitingSource[];
  }>({ focus: null, snapshot: state, sessionId, ownedPreviews: [], waitingWatches: channel.waitingWatchPages, waiting: [] });
  const activeFocus = sourceView.focus && (sourceView.focus.roomId !== selected ||
    (layout === "minimal" && "chat" in sourceView.focus)) ? null : sourceView.focus;
  const old = sourceView.snapshot;
  const sameSession = old && state && old.channel.id === state.channel.id && sourceView.sessionId === sessionId;
  // AppControl can retire a preview before the room removes its subscribed publication.
  const ownedPreviews = state?.publications.filter(p => p.kind === "screen" && (channel.ownedScreens.has(p.id)
    || sameSession && sourceView.ownedPreviews.some(prior => prior.id === p.id && prior.roomId === p.roomId && prior.sessionId === p.sessionId))) ?? [];
  if (old !== state || sourceView.sessionId !== sessionId || sourceView.waitingWatches !== channel.waitingWatchPages
    || ownedPreviews.length !== sourceView.ownedPreviews.length) {
    // Until this viewer joins a successor, the room names the source it last joined, so the
    // replacement of a pending successor names the same predecessor as that successor did.
    const successorOf = (roomId: string, id: string) => {
      const prior = [...old?.watchActivities ?? [], ...old?.publications.filter(p => p.kind === "screen") ?? []].find(s => s.id === id)?.predecessor?.id;
      const names = (live: { id: string; roomId: string; predecessor?: { id: string } }) => live.id !== id && live.roomId === roomId
        && !!live.predecessor && (live.predecessor.id === id || live.predecessor.id === prior);
      return state?.watchActivities.find(names) ?? state?.publications.find(p => p.kind === "screen" && names(p));
    };
    const waiting = sourceView.waiting.flatMap(source => {
      if (channel.recoveringViews?.get(source.id)?.roomId === source.roomId) return [{ ...source, recovering: true }];
      return !source.recovering && sameSession && state.channel.rooms.some(room => room.id === source.roomId && can(room, "read"))
      && !state.publications.some(live => live.kind === "screen" && live.id === source.id &&
        live.roomId === source.roomId && live.userId === source.userId)
      && !(state.watchActivities.some(live => live.id === source.id && live.roomId === source.roomId) && (state.watchSubscriptions.some(sub => sub.id === source.id) || channel.waitingWatchPages?.has(source.id))) ? [source] : [];
    });
    if (old && state && old.channel.id === state.channel.id) {
      let previousTitles: ReturnType<typeof shareTitles> | undefined;
      const viewed = [...old.publications.filter(p => p.kind === "screen").filter(p => old.subscriptions.includes(p.id) && !sourceView.ownedPreviews.includes(p)),
        ...old.watchActivities.filter(w => sourceView.waitingWatches?.has(w.id) || old.watchSubscriptions.some(s => s.id === w.id))];
      for (const source of viewed) {
        const recovering = channel.recoveringViews?.get(source.id)?.roomId === source.roomId;
        if ((!sameSession && !recovering) || waiting.some(w => w.id === source.id)) continue;
        const room = state.channel.rooms.find(r => r.id === source.roomId && can(r, "read"))
          ?? (recovering ? old.channel.rooms.find(r => r.id === source.roomId) : undefined);
        if (!room || source.sessionId === sessionId || [...state.publications, ...state.watchActivities].some(live => live.id === source.id)) continue;
        const next = successorOf(room.id, source.id);
        if (next && (channel.waitingWatchPages?.has(next.id) || state.watchSubscriptions.some(sub => sub.id === next.id) || state.subscriptions.includes(next.id))) continue;
        previousTitles ??= shareTitles(old, t);
        const displayTitle = previousTitles.get(shareTitleKey("playback" in source ? "watch" : "screen", source.id))!;
        waiting.push({ kind: "waiting", recovering, id: recovering ? source.id : next?.id ?? source.id, userId: source.userId, roomId: room.id, roomName: room.name,
          name: memberName(source.userId, old.users.find(u => u.id === source.userId)?.name),
          title: displayTitle.text, displayTitle,
          avatar: userProfile(old, channel.profiles, source.userId)?.avatar ?? undefined });
      }
    }
    const successor = activeFocus && "focusedId" in activeFocus && activeFocus.focusedId && successorOf(activeFocus.roomId, activeFocus.focusedId);
    setView({ ...sourceView, focus: successor ? { roomId: successor.roomId, focusedId: successor.id } : activeFocus, snapshot: state, sessionId, ownedPreviews, waitingWatches: channel.waitingWatchPages, waiting });
  } else if (activeFocus !== sourceView.focus) {
    setView({ ...sourceView, focus: activeFocus });
  }
  const setSourceView = useCallback((focus: SourceFocus) => setView(previous => ({ ...previous, focus })), []);
  const dismissWaiting = (id: string) => setView(previous => ({ ...previous, waiting: previous.waiting.filter(source => source.id !== id) }));

  const roomId = state?.channel.rooms.some(room => room.id === selected) ? selected : "";
  const publications = state?.publications ?? [];
  const screens = publications.filter(value => value.kind === "screen");
  const mine = screens.filter(value => channel.ownedScreens.has(value.id));
  const screenStages = new Map(screens.map(publication => {
    const stage = channel.ownedScreens.has(publication.id) ? undefined : channel.receiveStage(publication.id);
    const peer = stage?.peerId && state ? stagePeer(state, publication, stage.peerId) : undefined;
    const udpPreparation = state ? receivingUdpPreparation(state, publication, channel.nativePreparation) : undefined;
    const waitingForCapacity = stage?.step === "routing" && publication.audience.some(entry =>
      entry.sessionId === sessionId && entry.state === "preparing" && entry.waitingReason === "capacity");
    return [publication.id, stage && { ...stage, peer, udpPreparation, waitingForCapacity }] as const;
  }));
  const watched = screens.filter(value => !channel.ownedScreens.has(value.id)
    && (state?.subscriptions.includes(value.id) || screenStages.get(value.id)?.step === "requesting"));
  const activeScreens = [...mine, ...watched];
  const confirmedWatches = state?.watchActivities ?? [];
  const pendingWatches = channel.pendingOwnedWatches ?? [];
  const watches = [...confirmedWatches, ...pendingWatches.filter(activity => !confirmedWatches.some(value => value.id === activity.id))];
  const ownsWatch = (id: string) => watches.some(activity => activity.id === id && activity.sessionId === sessionId);
  const activeWatches = watches.filter(activity => ownsWatch(activity.id) || channel.waitingWatchPages?.has(activity.id) || state?.watchSubscriptions.some(value => value.id === activity.id));
  const stageWatches = watches.filter(activity => activity.roomId === roomId || activeWatches.includes(activity));
  // How many sources this viewer publishes in the selected room.
  const publishedCount = mine.filter(screen => screen.roomId === roomId).length
    + confirmedWatches.filter(watch => watch.roomId === roomId && watch.sessionId === sessionId).length;
  // Whether this viewer shares a source of their own in a room.
  const sharesIn = (id: string) => mine.some(source => source.roomId === id) || activeWatches.some(source => source.roomId === id && ownsWatch(source.id));
  const waitingSources = sourceView.waiting.filter(source => !channel.waitingWatchPages?.has(source.id) && screenStages.get(source.id)?.step !== "requesting");
  const activeSources = [...activeScreens, ...activeWatches, ...waitingSources];
  // Returning to chat keeps the players mounted, just like visiting another room.
  const stageRoom = activeFocus && "chat" in activeFocus ? null : roomId;
  const visibleScreens = activeSources.filter(source => source.roomId === stageRoom);
  const otherScreens = activeSources.filter(source => source.roomId !== stageRoom);
  const focusedScreen = activeFocus && "focusedId" in activeFocus ? activeFocus.focusedId : null;
  // OBS before its first picture is your share on this page alone: it stands on the stage and in the dock as it will once
  // OBS sends, waiting for OBS, and the room has it from its first picture.
  const obsWaits = channel.shareTargets(roomId).flatMap(target => {
    const input = target.kind !== "watch" && !screens.some(screen => screen.id === target.id) ? channel.externalInput(roomId, target) : undefined;
    return input?.started ? [{ target, input }] : [];
  });

  // A source this viewer starts in the selected room takes the stage's focus.
  const previousOwnedScreens = useRef<ReadonlySet<string>>(new Set(channel.ownedScreens));
  useEffect(() => {
    const owned = [...mine, ...obsWaits.map(({ target }) => ({ id: target.id, roomId })), ...watches.filter(activity => activity.sessionId === sessionId)];
    const added = owned.find(source => source.roomId === roomId && !previousOwnedScreens.current.has(source.id));
    previousOwnedScreens.current = new Set(owned.map(source => source.id));
    if (added) setSourceView({ roomId: added.roomId, focusedId: added.id });
  }, [roomId, [...mine, ...obsWaits.map(({ target }) => target)].map(source => source.id).join(","), watches.map(source => source.id).join(",")]);

  return {
    publications, screens, mine, screenStages, activeScreens,
    watches, confirmedWatches, pendingWatches, ownsWatch, activeWatches, stageWatches, publishedCount, sharesIn,
    waitingSources, activeSources, stageRoom, visibleScreens, otherScreens, obsWaits,
    activeFocus, focusedScreen, setSourceView, dismissWaiting,
  };
}

/** What the room's sources tell the regions that show them or act on them. */
export type RoomSources = ReturnType<typeof useRoomSources>;
