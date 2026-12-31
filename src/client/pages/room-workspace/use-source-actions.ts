import type { ShareAction } from "../../channel/components/ShareWait";
import { shareTitleKey, type shareTitles } from "../../channel/presentation";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../../channel/types";
import { useKeyedSettingsAction } from "../../ui/use-settings-action";
import type { RoomSources } from "./use-room-sources";

/** The room's operations on sources and the results they leave for the person: viewing a picture or a watch,
    starting, changing and stopping a share. A result outlives the surface that started it, so the workspace keeps them. */
export function useSourceActions(channel: ChannelController, sources: RoomSources, { session, connected, titles, nameOfRoom }: {
  /** The lifetime key of this viewer's session in the channel. */
  session: string;
  connected: boolean;
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
}) {
  const { publications, watches } = sources;
  // Viewing results show across the source offer, tile, help dialog and detached panel. A disconnection also ends
  // them: the connection notice says what it interrupted, so no picture reports it again.
  const sourceAction = useKeyedSettingsAction(JSON.stringify([session, connected]), [
    ...publications.map(publication => ({ id: `picture:${publication.id}` })), ...watches.map(activity => ({ id: `watch:${activity.id}` })),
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
  // Everything a share is asked to do reports here: its picker and its settings card close, and a new share moves from the
  // dock to its picture, while the operation goes on.
  const shareActions = useKeyedSettingsAction(session);
  const shareAction = (origin: string, target?: SourceTarget): ShareAction => ({
    error: target ? shareActions.errors.get(sourceActionKey(origin, target))?.code : undefined,
    run: (target, operation, source, title) => {
      const group = target.kind === "add" ? JSON.stringify([origin, source]) : undefined;
      void shareActions.run(sourceActionKey(origin, target), operation, title, group);
    },
    clearError: target => shareActions.clearError(sourceActionKey(origin, target)),
  });
  const stopped = useKeyedSettingsAction(session);
  const stopScreen = (origin: string, publicationId: string) =>
    stopped.run(shareTitleKey("screen", publicationId), () => channel.stopScreen(publicationId),
      titles.get(shareTitleKey("screen", publicationId))?.text ?? nameOfRoom(origin));
  const stopWatch = (origin: string, id: string) =>
    stopped.run(shareTitleKey("watch", id), () => channel.stopWatch(id), titles.get(shareTitleKey("watch", id))?.text ?? nameOfRoom(origin));
  /** Closing a waiting tile leaves the source it stands in for. */
  const closeWaiting = ({ id, sourceKind }: RoomSources["waitingSources"][number]) => sourceKind === "screen"
    ? attemptPicture(id, () => channel.unwatch(id)) : watchAction(id, () => channel.leaveWatch(id));
  return {
    sourceAction, watchAction, pictureFailure, clearPictureFailure, attemptPicture,
    shareActions, shareAction, stopped, stopScreen, stopWatch, closeWaiting,
  };
}

/** What the room's source operations offer the regions that start them or show their results. */
export type SourceActions = ReturnType<typeof useSourceActions>;
