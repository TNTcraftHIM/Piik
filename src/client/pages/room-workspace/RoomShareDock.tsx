import type { RefObject } from "react";
import { StartShare } from "../../channel/components/ChannelShareControl";
import { FailedShareRow, ShareRow } from "../../channel/components/ShareRow";
import { shareWait } from "../../channel/components/ShareWait";
import { ChannelShareListDisclosure } from "../../channel/components/ShareListDisclosure";
import type { useWatchSourceDialog } from "../../channel/components/use-watch-source-dialog";
import { externalInputError } from "../../channel/app-link";
import { compareShareKeys, shareTitleKey, type shareTitles } from "../../channel/presentation";
import { actionPending, sourceActionKey, type ChannelController, type SourceTarget } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import type { RoomSources } from "./use-room-sources";
import type { SourceActions } from "./use-source-actions";

/** The room's share dock: the start, each source this viewer shares in the room with its stop, and the starts that
    failed. From the first share on, one count stands in the start's place and opens them all. */
export function RoomShareDock({ channel, sources, actions, roomId, available, titles, connected, phone, density, startOnStage,
  pickerRequested, pickerSource, onPickerRequestHandled, onWatchSource, onFocusShare }: {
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
  onFocusShare(id: string): void;
}) {
  const { t } = useCopy();
  const { ownsWatch, publishedCount, obsWaits } = sources;
  const { shareActions, shareAction, stopScreen, stopWatch } = actions;
  const rail = density === "rail";
  const screenTitleFor = (id: string) => titles.get(shareTitleKey("screen", id))?.text;
  const shareTargets = channel.shareTargets(roomId);
  const startPrefix = sourceActionKey(roomId, { kind: "add", id: "" });
  const failedAdds = Array.from(shareActions.errors).flatMap(([key, error]) => {
    if (!key.startsWith(startPrefix)) return [];
    const id = key.slice(startPrefix.length);
    return shareTargets.some(target => target.id === id) ? [] : [{ id, title: error.label, code: error.code }];
  });
  const shareRow = (target: SourceTarget) => {
    const displayTitle = target.kind === "add" ? undefined : titles.get(shareTitleKey(target.kind, target.id));
    const ownScreen = target.kind === "screen" && channel.ownedScreens.has(target.id);
    const ownWatch = target.kind === "watch" && (ownsWatch(target.id) || channel.watchPlayers.get(target.id)?.owner);
    return <ShareRow key={sourceActionKey(roomId, target)} channel={channel} roomId={roomId} target={target} displayTitle={displayTitle}
      title={displayTitle?.text ?? (channel.externalInput(roomId, target)?.started ? "OBS" : t("screen.preparingShare"))}
      onFocus={() => onFocusShare(target.id)}
      // A started OBS input is already an owned screen, even before the room lists it.
      stop={ownScreen || ownWatch ? { run: () => ownScreen ? stopScreen(roomId, target.id) : stopWatch(roomId, target.id),
        busy: actionPending(channel.pending, "stop", target.id) } : undefined} />;
  };
  const orderedShareTargets = shareTargets.filter(target => target.kind !== "add" || !channel.browserCapturePreparation(roomId, target)).sort((a, b) => {
    // Pending Add rows still follow local operation order.
    if (a.kind === "add") return b.kind === "add" ? 0 : 1;
    if (b.kind === "add") return -1;
    return compareShareKeys(shareTitleKey(a.kind, a.id), shareTitleKey(b.kind, b.id));
  });
  const shareRows = orderedShareTargets.length + failedAdds.length;
  const captureRequest = orderedShareTargets.map(target => channel.nativeCaptureRequest(roomId, target)).find(Boolean);
  const failedInputs = orderedShareTargets.flatMap(target => {
    const input = channel.externalInput(roomId, target);
    return input?.started && externalInputError(input) ? [{ id: target.id, label: "screen.obsFailed" as const }] : [];
  });
  return <div className="c3-share-dock" data-tooltip-controls data-density={density}>
    <ChannelShareListDisclosure rowCount={shareRows} publishedCount={publishedCount} showLabel={!phone && !rail}
      confirmation={captureRequest}
      failures={[...failedInputs, ...failedAdds]}
      waitingForRoom={orderedShareTargets.some(target => shareWait(channel, roomId, target).roomAway)}>
      <StartShare key={roomId} channel={channel} roomId={roomId} disabled={!connected || !available}
        compact={(phone || rail) && !shareRows} secondary={publishedCount > 0 || obsWaits.length > 0 || !!captureRequest || startOnStage}
        openRequested={pickerRequested} pickerSource={pickerSource} onPickerRequestHandled={onPickerRequestHandled}
        onWatch={(target, onOtherSources) => onWatchSource(roomId, target, onOtherSources)}
        action={shareAction(roomId)} screenTitleFor={screenTitleFor} />
      {orderedShareTargets.map(shareRow)}
      {failedAdds.map(({ id, title, code }) => <FailedShareRow key={id} id={id} title={title ?? t("host.shareStartFailed")} error={code}
        onDismiss={() => shareAction(roomId).clearError({ kind: "add", id })} />)}
    </ChannelShareListDisclosure>
  </div>;
}
