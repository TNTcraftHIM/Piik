import { useLayoutEffect, useRef } from "react";
import { CaptureSourceCard } from "../../components/living/CaptureSourceCard";
import { Btn } from "../../components/living/primitives";
import { formatMediaTime } from "../../media/media-time";
import type { NativePageCandidate } from "../../native/wire";
import { useCopy } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ChannelSettingsError } from "./ChannelSettingsDialog";

/** The address of a webpage open in the person's App, with the way back to its window. */
export function OpenedPageAddress({ page, onFocus }: { page: { pageId: string; url: string }; onFocus(): Promise<void> }) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction(true, page.pageId);
  return <>
    <p className="lr-source-option-copy"><small>{t("watch.url")}</small><span>{page.url}</span></p>
    <Btn icon="window" quiet size="compact" title="watch.openedPage" cap="watch.openedPage" onClick={() => { void run(onFocus); }} />
    <ChannelSettingsError error={error} />
  </>;
}

/** The videos found on an opened webpage. Focus starts at what the person is asked to do. */
export function PageVideoChoice({ videos, busy, onChoose }: { videos: readonly NativePageCandidate[]; busy: boolean; onChoose(id: string): void }) {
  const { t } = useCopy();
  const instruction = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => { instruction.current?.focus(); }, []);
  return <>
    <p ref={instruction} tabIndex={-1}>{t(busy ? "watch.preparingVideo" : videos.length ? "watch.chooseVideo" : "watch.waitForVideo")}</p>
    {videos.length > 0 && <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
      {videos.map((video, index) => <CaptureSourceCard key={video.id} title={video.title || t("watch.videoNumber", { number: String(index + 1) })}
        description={video.duration ? formatMediaTime(video.duration) : undefined}
        action={t("watch.selectVideoNamed", { name: video.title || String(index + 1) })}
        icon="play" disabled={busy} onSelect={() => onChoose(video.id)} />)}
    </div>}
  </>;
}
