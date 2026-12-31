import { useEffect } from "react";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { channelErrorCopy } from "../../ui/error-presentation";
import { useSettingsAction } from "../../ui/use-settings-action";
import { readableRoom, type WatchActivity } from "../protocol";
import type { ChannelController } from "../types";
import { ChannelSettingsActions, ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { OpenedPageAddress, PageVideoChoice } from "./OpenedWatchPage";
import "./channel-share-control.css";

/** A viewer opens the shared webpage in their own App and picks the video that follows the sharer. */
export function OriginalPageDialog({ channel, activity: { id, roomId }, onClose }: {
  channel: ChannelController; activity: Pick<WatchActivity, "id" | "roomId">; onClose(): void;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const page = channel.originalPage(id), busy = channel.pending.has(`watch-video:${id}`);
  const open = () => { void run(() => channel.openOriginalPage(id)); };
  useEffect(open, [id]);
  const close = () => { channel.cancelWatchPage(id); onClose(); };
  return <ChannelSettingsDialog compact className="c3-watch-source-dialog" title={t("watch.start")}
    caption={readableRoom(channel.state?.channel.rooms, roomId)?.name} error={channelErrorCopy(error)} onClose={close}>
    <div className="c3-settings-panels c3-external-input">
      {page ? <>
        <OpenedPageAddress page={page} onFocus={() => channel.focusOriginalPage(id)} />
        <PageVideoChoice videos={page.candidates} busy={busy} onChoose={video => { void run(() => channel.chooseOriginalPageVideo(id, video), onClose); }} />
        <ChannelSettingsActions><Btn icon="x" quiet size="compact" title="common.cancel" cap="common.cancel" onClick={close} /></ChannelSettingsActions>
      </> : <>
        <p role="status">{t(busy ? "watch.openingPage" : "watch.pageUnavailable")}</p>
        <ChannelSettingsActions>
          <Btn icon="x" quiet title="common.cancel" cap="common.cancel" onClick={close} />
          <Btn icon="refresh" tone="primary" title="common.retry" cap="common.retry" busy={busy} disabled={busy} onClick={open} />
        </ChannelSettingsActions>
      </>}
    </div>
  </ChannelSettingsDialog>;
}
