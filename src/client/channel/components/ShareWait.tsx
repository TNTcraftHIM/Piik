import { Btn } from "../../components/living/primitives";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { activateNativePicker } from "../../native/activation";
import type { NativeCaptureRequest } from "../app-link";
import { keptForRoom } from "../presentation";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-share-control.css";

/** One share's operations and what came of the last one. The room keeps the result, so it outlives the surface that asked,
    and it stays until the share's next operation or until the person puts it away. */
export type ShareAction = {
  error?: string;
  /** A new share's failure replaces the failure of an earlier try with the same source. */
  run(target: SourceTarget, operation: () => Promise<void>, source?: string, title?: string): void;
  clearError(target: SourceTarget): void;
};

export type ShareWait = ReturnType<typeof shareWait>;

/** What a share's start or change waits for, read once from Session. */
export function shareWait(channel: ChannelController, roomId: string, target: SourceTarget) {
  const request = channel.nativeCaptureRequest(roomId, target);
  const committing = channel.sourceSelectionCommitting(roomId, target);
  const preparation = channel.browserCapturePreparation(roomId, target);
  // A share kept for a room that went away runs on, but nobody can watch it until the room is back.
  const roomAway = keptForRoom(channel, target.id);
  return { request, committing, preparation, roomAway,
    cancellable: !!request || !committing && (!!preparation || channel.pending.has(sourceActionKey(roomId, target))) };
}

function useShareWaitText(target: SourceTarget, { committing, preparation, roomAway }: ShareWait) {
  const { t, lang } = useCopy();
  return committing ? joinCompleteSentences(lang, [t(target.kind === "add" ? "screen.startingShare" : "screen.switchingSource"), t("screen.commitSubmitted")])
    : preparation ? t(preparation === "picker" ? "host.capture.chooseInSystem" : "host.capture.preparingPicture")
    : roomAway ? t("screen.waitingForRoom") : undefined;
}

export function ShareWaitText({ target, wait }: { target: SourceTarget; wait: ShareWait }) {
  const text = useShareWaitText(target, wait);
  return text && <span className="c3-share-wait c3-share-phase" role="status">{text}</span>;
}

export function captureConfirmationLabel(request: NativeCaptureRequest) {
  return request.kind === "microphone" ? "native.confirmMicrophoneInApp" : "native.confirmInApp";
}

function ConfirmInApp({ request, compact }: { request: NativeCaptureRequest; compact: boolean }) {
  const label = captureConfirmationLabel(request);
  return <Btn title={label} {...(compact ? { icon: "piikApp" as const } : { cap: label })}
    size="compact" tone="primary" textTooltip={compact} onClick={() => activateNativePicker(request.activationURL)} />;
}

/** What a waiting start or change asks of the person: confirm it in the App, or cancel it. */
export function ShareWaitActions({ channel, roomId, target, wait, compact }: {
  channel: ChannelController; roomId: string; target: SourceTarget; wait: ShareWait;
  /** On a picture's row the actions are icons. */
  compact: boolean;
}) {
  const label = wait.preparation ? "host.capture.cancelPreparation" : "common.cancel";
  return <>
    {wait.request && <ConfirmInApp request={wait.request} compact={compact} />}
    <Btn icon="x" title={label} cap={compact ? undefined : label} size="compact" quiet textTooltip={compact} onClick={event => {
      // The primary button can become the source picker during this click.
      event?.preventDefault();
      void channel.cancelScreenSelection(roomId, target).catch(() => {});
    }} />
  </>;
}

export function ShareFailure({ error, onDismiss }: { error?: string; onDismiss(): void }) {
  return error && <span className="c3-share-wait c3-share-failure">
    <ChannelSettingsError error={error} />
    <Btn icon="x" title="notice.dismiss" textTooltip size="dense" quiet onClick={onDismiss} />
  </span>;
}

/** Under a picture: what its owner's share waits for, else what came of its last change. While the share's settings are
    open they say it, so this line gives way to them. */
export function ShareStatus({ channel, roomId, target, action }: {
  channel: ChannelController; roomId: string; target: SourceTarget; action: ShareAction;
}) {
  const wait = shareWait(channel, roomId, target);
  return wait.committing || wait.preparation ? <ShareWaitText target={target} wait={wait} />
    : <ShareFailure error={action.error} onDismiss={() => action.clearError(target)} />;
}
