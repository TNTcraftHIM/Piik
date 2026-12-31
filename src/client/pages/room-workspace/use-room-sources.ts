import { useCallback, useEffect, useRef, useState } from "react";
import { memberName } from "../../channel/member-name";
import type { ViewSource } from "../../channel/protocol";
import { displayProfile, groupTitles, returnsByItself, screenStageStatus, shareTitleKey } from "../../channel/presentation";
import type { ChannelController } from "../../channel/types";
import type { RoomLayout } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";

/** Two or more pictures that stand equal. A picture opened beside them joins them; the person chose this layout. */
export function standsTiled(stage: readonly { id: string }[], focusedId: string | null): boolean {
  return stage.length > 1 && !stage.some(source => source.id === focusedId);
}

/** What the selected room's stage looks at: one of its sources, its chat, or nothing chosen yet. */
export type SourceFocus = { roomId: string; focusedId: string | null } | { roomId: string; chat: true } | null;

/** The sources this viewer has across the site, and which of them the selected room's stage shows.
    The large picture passes its place to its successor, so this remembers the previous snapshot and moves the focus while
    rendering. Call it above the workspace: React then renders the caller again before the workspace renders once for each snapshot. */
export function useRoomSources(channel: ChannelController, selected: string, layout: RoomLayout) {
  const { t } = useCopy();
  const { state, sessionId } = channel;
  const [sourceView, setView] = useState<{
    focus: SourceFocus;
    /** The picture in theater, beside the focus, so leaving theater shows the stage as it was. */
    theaterId: string | null;
    snapshot: ChannelController["state"];
  }>({ focus: null, theaterId: null, snapshot: state });
  const activeFocus = sourceView.focus && (sourceView.focus.roomId !== selected ||
    (layout === "minimal" && "chat" in sourceView.focus)) ? null : sourceView.focus;
  if (sourceView.snapshot !== state) {
    const shares = (from: typeof state) => [...from?.watchActivities ?? [], ...from?.publications.filter(p => p.kind === "screen") ?? []];
    // The large picture's successor takes its place.
    const succeeded = (id: string) => {
      // One that was still waited for held an earlier picture's place, and the room names that picture for its successor too.
      const prior = shares(sourceView.snapshot).find(source => source.id === id);
      const held = (source?: ViewSource) => !!source && (source.id === id || source.id === prior?.predecessor?.id);
      return shares(state).find(next => next.id !== id && next.roomId === selected && (!prior || next.userId === prior.userId)
        && (held(next.predecessor) || held(channel.waitingWatchPages?.get(next.id))))?.id ?? id;
    };
    const focus = activeFocus && "focusedId" in activeFocus && activeFocus.focusedId
      ? { ...activeFocus, focusedId: succeeded(activeFocus.focusedId) } : activeFocus;
    setView({ focus, theaterId: sourceView.theaterId && succeeded(sourceView.theaterId), snapshot: state });
  } else if (activeFocus !== sourceView.focus) {
    setView({ ...sourceView, focus: activeFocus });
  }
  const setSourceView = useCallback((focus: SourceFocus) => setView(previous => ({ ...previous, focus })), []);
  const setTheater = useCallback((theaterId: string | null) => setView(previous => ({ ...previous, theaterId })), []);
  const roomId = state?.channel.rooms.some(room => room.id === selected) ? selected : "";
  const publications = state?.publications ?? [];
  const screens = publications.filter(value => value.kind === "screen");
  const mine = screens.filter(value => channel.ownedScreens.has(value.id));
  const screenStages = new Map(screens.map(publication => {
    const stage = channel.ownedScreens.has(publication.id) ? undefined : channel.receiveStage(publication.id);
    return [publication.id, state ? screenStageStatus(state, publication, sessionId, stage, channel.nativePreparation) : undefined] as const;
  }));
  const watched = screens.filter(value => !channel.ownedScreens.has(value.id)
    && (state?.subscriptions.includes(value.id) || channel.waitingWatchPages?.has(value.id) || screenStages.get(value.id)?.step === "requesting"));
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
  // A missing source keeps the title and number it had when the room last listed it.
  const online = channel.missingSources?.some(source => source.returning)
    ? new Set(state?.channel.rooms.filter(room => room.available).map(room => room.id)) : undefined;
  const waitingSources = (channel.missingSources ?? []).map(({ id, kind, roomId, userId, seen, returning }) => {
    const displayTitle = groupTitles(seen, t).get(shareTitleKey(kind, id))!;
    return { kind: "waiting" as const, sourceKind: kind, id, roomId, userId, recovering: returning,
      roomAway: returning && !online?.has(roomId),
      name: memberName(userId, seen.user?.name), title: displayTitle.text, displayTitle,
      avatar: displayProfile(seen.user, channel.profiles.get(userId))?.avatar ?? undefined };
  });
  const activeSources = [...activeScreens, ...activeWatches, ...waitingSources];
  // Returning to chat keeps the players mounted, just like visiting another room.
  const stageRoom = activeFocus && "chat" in activeFocus ? null : roomId;
  // An ended share leaves the stage to the live pictures there. It is still followed, so it comes back by itself.
  const hasLivePicture = [...activeScreens, ...activeWatches].some(source => source.roomId === stageRoom);
  const visibleScreens = activeSources.filter(source => source.roomId === stageRoom
    && !(hasLivePicture && "recovering" in source && !source.recovering));
  const otherScreens = activeSources.filter(source => source.roomId !== stageRoom);
  const focusedScreen = activeFocus && "focusedId" in activeFocus ? activeFocus.focusedId : null;
  const main = visibleScreens.length === 1 ? visibleScreens[0] : visibleScreens.find(source => source.id === focusedScreen);
  const turnedPictureId = main && !channel.ownedScreens.has(main.id)
    && (!("recovering" in main) || main.recovering && main.sourceKind === "screen") ? main.id : null;
  // OBS before its first picture is your share on this page alone: it stands on the stage and in the dock as it will once
  // OBS sends, waiting for OBS, and the room has it from its first picture.
  const obsWaits = channel.shareTargets(roomId).flatMap(target => {
    const input = target.kind !== "watch" && !screens.some(screen => screen.id === target.id) ? channel.externalInput(roomId, target) : undefined;
    return input?.started ? [{ target, input }] : [];
  });

  // A source this viewer starts in the selected room takes the stage's focus, unless the pictures there stand tiled.
  const previousOwnedScreens = useRef<ReadonlySet<string>>(new Set(channel.ownedScreens));
  useEffect(() => {
    const owned = [...mine, ...obsWaits.map(({ target }) => ({ id: target.id, roomId })), ...watches.filter(activity => activity.sessionId === sessionId)];
    // A share that returns after its room was away has a new id, but the person did not start it again.
    const added = owned.find(source => source.roomId === roomId && !previousOwnedScreens.current.has(source.id) && !returnsByItself(channel, source.id));
    previousOwnedScreens.current = new Set(owned.map(source => source.id));
    const others = [...obsWaits.map(({ target }) => target), ...visibleScreens].filter(source => source.id !== added?.id);
    if (added && !standsTiled(others, focusedScreen)) setSourceView({ roomId: added.roomId, focusedId: added.id });
  }, [roomId, [...mine, ...obsWaits.map(({ target }) => target)].map(source => source.id).join(","), watches.map(source => source.id).join(",")]);

  return {
    publications, screens, mine, screenStages, activeScreens,
    watches, confirmedWatches, pendingWatches, ownsWatch, activeWatches, stageWatches, publishedCount, sharesIn,
    waitingSources, activeSources, stageRoom, visibleScreens, otherScreens, obsWaits,
    activeFocus, focusedScreen, turnedPictureId, setSourceView, theaterId: sourceView.theaterId, setTheater,
  };
}

/** What the room's sources tell the regions that show them or act on them. */
export type RoomSources = ReturnType<typeof useRoomSources>;
