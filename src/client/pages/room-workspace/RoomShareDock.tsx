import type { RefObject } from "react";
import { ChannelShareControl } from "../../channel/components/ChannelShareControl";
import { ChannelShareListDisclosure } from "../../channel/components/ShareListDisclosure";
import type { useWatchSourceDialog } from "../../channel/components/WatchSourceDialog";
import { externalInputError } from "../../channel/app-link";
import { compareShareKeys, shareTitleKey, type shareTitles } from "../../channel/presentation";
import { actionPending, sourceActionKey, type ChannelController, type SourceTarget } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import type { RoomSources } from "./use-room-sources";
import type { SourceActions } from "./use-source-actions";

/** The room's share dock: the start, each source this viewer shares in the room with its stop, and the starts that
    failed. Rows for a rail or a bar, and more than one row anywhere, fold behind one disclosure. */
export function RoomShareDock({ channel, sources, actions, roomId, available, titles, connected, phone, density, startOnStage,
  pickerRequested, pickerSource, onPickerRequestHandled, onWatchSource }: {
  channel: ChannelController;
  sources: RoomSources;
  actions: SourceActions;
  roomId: string;
  /** The room is open, so a share can start in it. */
  available: boolean;
  titles: ReturnType<typeof shareTitles>;
  connected: boolean;
  phone: boolean;
  density: "rows" | "rail" | "bar";
  /** The empty stage shows its own start, so the dock's start steps back. */
  startOnStage: boolean;
  /** Something in the workspace asked this room's picker to open. */
  pickerRequested: boolean;
  pickerSource: RefObject<HTMLButtonElement | null>;
  onPickerRequestHandled(): void;
  onWatchSource: ReturnType<typeof useWatchSourceDialog>["openWatchSource"];
}) {
  const { t } = useCopy();
  const { ownsWatch, publishedCount, obsWaits } = sources;
  const { shareStart, shareStartAction, stopScreen, stopWatch } = actions;
  const rail = density === "rail";
  const screenTitleFor = (id: string) => titles.get(shareTitleKey("screen", id))?.text;
  const shareTargets = channel.shareTargets(roomId);
  const startPrefix = sourceActionKey(roomId, { kind: "add", id: "" });
  const failedAdds = Array.from(shareStart.errors).flatMap(([key, error]) => {
    if (!key.startsWith(startPrefix)) return [];
    const id = key.slice(startPrefix.length);
    return shareTargets.some(target => target.id === id) ? [] : [{ id, title: error.label, code: error.code }];
  });
  const shareControl = (target: SourceTarget | undefined, compact: boolean, failed?: { title?: string }) => {
    const displayTitle = target && target.kind !== "add" ? titles.get(shareTitleKey(target.kind, target.id)) : undefined;
    const title = target && (displayTitle?.text ?? failed?.title ?? (channel.externalInput(roomId, target)?.started ? "OBS" : t("screen.preparingShare")));
    const ownScreen = target?.kind === "screen" && channel.ownedScreens.has(target.id);
    const ownWatch = target?.kind === "watch" && (ownsWatch(target.id) || channel.watchPlayers.get(target.id)?.owner);
    // A started OBS input is already an owned screen, even before the room lists it.
    const canStop = target && (ownScreen || ownWatch);
    return <ChannelShareControl key={target ? sourceActionKey(roomId, target) : roomId} channel={channel} roomId={roomId}
      target={target} title={title} displayTitle={displayTitle} row={!!target} failed={!!failed}
      dock compact={compact}
      secondaryStart={publishedCount > 0 || obsWaits.length > 0 || startOnStage} disabled={!connected || !available}
      stopAction={canStop ? { run: () => ownScreen ? stopScreen(roomId, target.id) : stopWatch(roomId, target.id),
        busy: actionPending(channel.pending, "stop", target.id) } : undefined}
      openRequested={!target && pickerRequested} pickerSource={pickerSource} onPickerRequestHandled={onPickerRequestHandled}
      onWatch={(target, onOtherSources, restoreFocus) => onWatchSource(roomId, target, onOtherSources, restoreFocus)}
      startAction={shareStartAction(roomId, target)}
      screenTitleFor={screenTitleFor} />;
  };
  const orderedShareTargets = shareTargets.filter(target => target.kind !== "add" || !channel.browserCapturePreparation(roomId, target)).sort((a, b) => {
    // Pending Add rows still follow local operation order.
    if (a.kind === "add") return b.kind === "add" ? 0 : 1;
    if (b.kind === "add") return -1;
    return compareShareKeys(shareTitleKey(a.kind, a.id), shareTitleKey(b.kind, b.id));
  });
  const shareRows = orderedShareTargets.length + failedAdds.length;
  const compactDock = density !== "rows" || shareRows > 1;
  const captureRequest = compactDock && orderedShareTargets.map(target => channel.nativeCaptureRequest(roomId, target)).find(Boolean);
  const failedInputs = orderedShareTargets.flatMap(target => {
    const input = channel.externalInput(roomId, target);
    return input?.started && externalInputError(input) ? [{ id: target.id, label: t("screen.obsFailed") }] : [];
  });
  return <div className="c3-share-dock" data-tooltip-controls data-density={density}>
    <ChannelShareListDisclosure rowCount={shareRows} publishedCount={publishedCount} showLabel={density === "rows"}
      confirmation={captureRequest ? { request: captureRequest, compact: rail } : undefined}
      failures={[...failedAdds, ...failedInputs]} compact={compactDock}>
      {shareControl(undefined, (phone || rail) && !orderedShareTargets.length && !failedAdds.length)}
      {orderedShareTargets.map(target => shareControl(target, false))}
      {failedAdds.map(({ id, title }) => shareControl({ kind: "add", id }, true, { title: title ?? t("host.start") }))}
    </ChannelShareListDisclosure>
  </div>;
}
