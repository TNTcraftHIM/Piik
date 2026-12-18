import type { ShareStartAction } from "../../channel/components/ChannelShareControl";
import { shareTitleKey, type shareTitles } from "../../channel/presentation";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../../channel/types";
import { useKeyedSettingsAction } from "../../ui/use-settings-action";
import type { RoomSources } from "./use-room-sources";

/** The room's operations on sources and the results they leave for the person: viewing a picture or a watch,
    starting a share and stopping one. A result outlives the surface that started it, so the workspace keeps them. */
export function useSourceActions(channel: ChannelController, sources: RoomSources, { session, connected, titles, nameOfRoom }: {
  /** The lifetime key of this viewer's session in the channel. */
  session: string;
  connected: boolean;
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
}) {
  const { publications, watches, mine, dismissWaiting } = sources;
  // Viewing results show across the source offer, tile, help dialog and detached panel. A disconnection also ends
  // them: the connection notice says what it interrupted, so no picture reports it again.
  const sourceAction = useKeyedSettingsAction(JSON.stringify([session, connected]), [
    ...publications.map(publication => ({ id: `picture:${publication.id}` })), ...watches.map(activity => ({ id: `watch:${activity.id}` })),
    ...mine.map(publication => ({ id: `microphone:${publication.id}` })),
  ]);
  const watchAction = (id: string, operation: () => Promise<void>) => {
    void sourceAction.run(`watch:${id}`, operation);
  };
  const pictureFailure = (id: string) => sourceAction.errors.get(`picture:${id}`)?.code ?? channel.screenPreviewFailure(id);
  const clearPictureFailure = (id: string) => {
    sourceAction.clearError(`picture:${id}`);
    channel.clearScreenPreviewFailure(id);
  };
  const attemptPicture = (id: string, operation: () => Promise<void>) => {
    channel.clearScreenPreviewFailure(id);
    void sourceAction.run(`picture:${id}`, operation);
  };
  // A share start reports here: the picker closes first, and the room's share control moves to the tile once sharing starts.
  const shareStart = useKeyedSettingsAction(session);
  const shareStartAction = (origin: string, target?: SourceTarget): ShareStartAction => ({
    error: target ? shareStart.errors.get(sourceActionKey(origin, target))?.code : undefined,
    run: (target, operation, onSuccess, candidateTitle) => {
      void shareStart.run(sourceActionKey(origin, target), async () => {
        await operation();
        onSuccess?.();
      }, candidateTitle);
    },
    clearError: target => shareStart.clearError(sourceActionKey(origin, target)),
  });
  const stopped = useKeyedSettingsAction(session);
  const stopScreen = (origin: string, publicationId: string) =>
    stopped.run(shareTitleKey("screen", publicationId), () => channel.stopScreen(publicationId),
      titles.get(shareTitleKey("screen", publicationId))?.text ?? nameOfRoom(origin));
  const stopWatch = (origin: string, id: string) =>
    stopped.run(shareTitleKey("watch", id), () => channel.stopWatch(id), titles.get(shareTitleKey("watch", id))?.text ?? nameOfRoom(origin));
  // Closing a waiting tile also ends what still holds it: a recovering view, a player, a waiting page or a pending request.
  const closeWaiting = (id: string) => {
    const recovering = channel.recoveringViews?.get(id);
    if (recovering?.kind === "screen" || channel.waitingForScreen?.(id)) attemptPicture(id, () => channel.unwatch(id));
    else if (recovering?.kind === "watch" || channel.watchPlayers.has(id) || channel.waitingWatchPages?.has(id)) watchAction(id, () => channel.leaveWatch(id));
    else if (channel.state?.publications.some(p => p.id === id && p.kind === "screen") && channel.pending.has(`watch:${id}`)) attemptPicture(id, () => channel.unwatch(id));
    dismissWaiting(id);
  };
  return {
    sourceAction, watchAction, pictureFailure, clearPictureFailure, attemptPicture,
    shareStart, shareStartAction, stopped, stopScreen, stopWatch, closeWaiting,
  };
}

/** What the room's source operations offer the regions that start them or show their results. */
export type SourceActions = ReturnType<typeof useSourceActions>;
