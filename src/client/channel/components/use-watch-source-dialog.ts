import { useEffect, useEffectEvent, useRef, useState } from "react";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../types";

/** Dismiss an uncommitted selection even when the dialog module has not arrived.
 *  Successful publication closes the surface directly, without cancelling its source. */
export function dismissWatchSource({ channel, roomId, target, onClose }: {
  channel: Pick<ChannelController, "sourceSelectionCommitting" | "pending" | "watchPage" | "watchPreview" | "cancelScreenSelection">;
  roomId: string; target: SourceTarget; onClose(): void;
}) {
  if (channel.sourceSelectionCommitting(roomId, target)) return;
  if (channel.pending.has(sourceActionKey(roomId, target)) || channel.watchPage(roomId, target) || channel.watchPreview(roomId, target)) {
    void channel.cancelScreenSelection(roomId, target).catch(() => {});
  }
  onClose();
}

/** The room page shows one source dialog, opened here or from a published App webpage. */
export function useWatchSourceDialog(cancelSelection: ChannelController["cancelScreenSelection"], selectRoom: (id: string) => void) {
  const [watchSource, setWatchSource] = useState<{ roomId: string; target: SourceTarget; address: string; onOtherSources?(): void } | null>(null);
  // An address left to connect the App first is there again when the dialog next opens.
  const keptAddress = useRef("");
  const openWatchSource = (roomId: string, target: SourceTarget, onOtherSources?: () => void) => {
    if (watchSource && sourceActionKey(watchSource.roomId, watchSource.target) !== sourceActionKey(roomId, target))
      void cancelSelection(watchSource.roomId, watchSource.target).catch(() => {});
    setWatchSource({ roomId, target, address: keptAddress.current, onOtherSources });
    keptAddress.current = "";
  };
  const requested = useEffectEvent((event: Event) => {
    const { roomId, activityId } = (event as CustomEvent<{ roomId: string; activityId: string }>).detail;
    selectRoom(roomId);
    openWatchSource(roomId, { kind: "watch", id: activityId });
  });
  useEffect(() => {
    window.addEventListener("piik-watch-source-picker", requested);
    return () => window.removeEventListener("piik-watch-source-picker", requested);
  }, []);
  return { watchSource, setWatchSource, openWatchSource, keepAddress: (address: string) => { keptAddress.current = address; } };
}
