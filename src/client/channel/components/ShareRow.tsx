import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import type { ShareDisplayTitle } from "../presentation";
import type { ChannelController, SourceTarget } from "../types";
import { ShareTitleText } from "./ShareTitle";
import { ShareFailure, shareWait, ShareWaitActions, ShareWaitText } from "./ShareWait";
import "./channel-share-control.css";

/** One share in the dock: its name, which leads to its picture, and Stop; while it starts or changes, what that waits for.
    Its settings and results stay with the picture. */
export function ShareRow({ channel, roomId, target, title, displayTitle, onFocus, stop }: {
  channel: ChannelController; roomId: string; target: SourceTarget; title: string; displayTitle?: ShareDisplayTitle;
  onFocus(): void;
  stop?: { run(): Promise<void>; busy: boolean };
}) {
  const { t } = useCopy();
  const wait = shareWait(channel, roomId, target);
  const running = target.kind !== "add" && !wait.cancellable, live = running && !wait.roomAway;
  return <span className="c3-share-feedback" data-share-row data-source-id={target.id} data-compact-live-row={running || undefined}>
    <ShareTitleText className="c3-share-row-title" title={title} displayTitle={displayTitle} within={live ? name =>
      <button type="button" className="c3-share-row-focus" onClick={onFocus}>
        <span className="c3-share-live-dot" aria-hidden="true" />{name}</button> : undefined} />
    {(wait.cancellable || stop) && <span className="c3-share-actions" role="group" aria-label={title}>
      {wait.cancellable ? <ShareWaitActions channel={channel} roomId={roomId} target={target} wait={wait} compact={false} />
        : stop && <Btn movesAway icon="stop" size="compact" tone="danger" title={{ text: t("screen.stopSharing", { title }) }} textTooltip
          disabled={stop.busy} busy={stop.busy} onClick={() => void stop.run()} />}
    </span>}
    <ShareWaitText target={target} wait={wait} />
  </span>;
}

/** A share that could not start, until the person dismisses it. */
export function FailedShareRow({ id, title, error, onDismiss }: { id: string; title: string; error: string; onDismiss(): void }) {
  return <div className="c3-share-instance" data-source-id={id} role="group" aria-label={title}>
    <ShareTitleText className="c3-share-row-title" title={title} /><ShareFailure error={error} onDismiss={onDismiss} />
  </div>;
}
