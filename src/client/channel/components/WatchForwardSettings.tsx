import { useEffect, useRef, useState } from "react";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { CaptureSourceCard } from "../../components/living/CaptureSourceCard";
import { LoadingStatus } from "../../components/living/WaitingStatus";
import type { AppPageMediaSelection } from "../app-link";
import type { ChannelController } from "../types";
import type { WatchMediaSources } from "../watch-page-media";
import { indexedMediaSelection } from "../watch-indexed-source";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { WatchIndexedTrackPicker, WatchMpdSourcePicker } from "./WatchIndexedTrackPicker";

/** A webpage share's settings: whether this device forwards the page's media to the room, and from which of its sources. */
export function WatchForwardSettings({ channel, activityId, disabled }: { channel: ChannelController; activityId: string; disabled: boolean }) {
  const { t } = useCopy();
  const [sources, setSources] = useState<WatchMediaSources | null>(null);
  const discovery = useRef<AbortController | null>(null);
  useEffect(() => () => discovery.current?.abort(), [activityId]);
  const cancel = () => { discovery.current?.abort(); discovery.current = null; setSources(null); };
  const { error, run } = useSettingsAction();
  const activity = channel.state?.watchActivities.find(value => value.id === activityId);
  const busy = channel.pending.has(`watch-source:${activityId}`);
  const player = channel.watchPlayers.get(activityId);
  const retained = player?.media.retainedByteSource;
  const forwarding = activity?.byteSource || player?.forwarding.desired;
  const failure = error ?? sources?.error;
  const forward = (choice: AppPageMediaSelection) => {
    discovery.current?.abort();
    const controller = discovery.current = new AbortController();
    void run(() => channel.setWatchByteSource(activityId, choice, controller.signal));
  };
  const hasMpdTracks = !!sources?.mpd.find(choice => choice.catalog)?.catalog?.tracks.length;
  const hasChooserHelp = !!(sources?.choices.length || sources?.indexed.length || hasMpdTracks);
  // One way to forward with its commit on screen is the step's one picker: Cancel joins that commit.
  const lone = !!sources && [sources.choices, sources.indexed, sources.mpd].filter(way => way.length).length === 1
    && (sources.indexed.length > 0 || hasMpdTracks);
  const cancelAction = <Btn icon="x" quiet title="common.cancel" cap="common.cancel" disabled={busy} onClick={cancel} />;
  return <div className="c3-watch-forward-settings c3-external-input">
    {/* The chooser's own lines say what confirming uses. */}
    {(forwarding || retained || !hasChooserHelp) && <p>{t("watch.forward.upload")}</p>}
    {forwarding ? <><p role="status">{t(activity?.byteSource ? "watch.forward.active" : "watch.forward.recovering")}</p>
      <Btn icon="stop" title="watch.forward.stop" cap="watch.forward.stop" disabled={disabled || busy} busy={busy}
        onClick={() => { void run(() => channel.setWatchByteSource(activityId, null), cancel); }} /></>
      : retained ? <Btn icon="share" title="watch.forward.resume" cap="watch.forward.resume" disabled={disabled || busy} busy={busy}
        onClick={() => forward(retained.resourceId)} />
      : sources === null ? <>
        {busy ? <LoadingStatus label="watch.forward.findingSources" compact />
          : <Btn icon="share" title="watch.forward.prepare" cap="watch.forward.prepare" disabled={disabled}
            onClick={() => { discovery.current?.abort(); const controller = discovery.current = new AbortController();
              const publish = (value: WatchMediaSources) => { if (!controller.signal.aborted) setSources(value); };
              void run(() => channel.watchMediaChoices(activityId, controller.signal, publish), publish); }} />}
        {busy && <Btn icon="x" quiet title="common.cancel" cap="common.cancel" onClick={cancel} />}
      </> : <>
        {sources.choices.length > 0 && <><p>{t("watch.forward.choose")}</p><div className="lr-source-picker-list" data-text-list>
          {sources.choices.map(choice => {
            const source = new URL(choice.displayURL), name = choice.name || source.host;
            return <CaptureSourceCard key={choice.id} title={name} description={source.host + source.pathname}
              action={t("watch.forward.enableNamed", { name })} icon="play"
              disabled={disabled || busy} onSelect={() => forward(choice.id)} />;
          })}
        </div></>}
        {/* Indexed tracks and an inspected manifest are alternatives: each commit is filled only while it is the one way to forward. */}
        <WatchIndexedTrackPicker choices={sources.indexed} primary={!sources.mpd.some(choice => choice.catalog)} onRetry={sources.retryIndexed} disabled={disabled} busy={busy}
          cancel={lone ? cancelAction : undefined}
          onConfirm={(videoId, audioId) => {
            const video = sources.indexed.find(value => value.candidate.id === videoId)?.inspection;
            const audio = audioId ? sources.indexed.find(value => value.candidate.id === audioId)?.inspection : undefined;
            if (video) forward(indexedMediaSelection(video, audio));
          }} />
        {sources.mpd.length > 0 && <WatchMpdSourcePicker choices={sources.mpd} primary={!sources.indexed.length} disabled={disabled} busy={busy} onConfirm={forward}
          cancel={lone ? cancelAction : undefined}
          onInspect={(choiceId, signal) => run(async () => {
            const catalog = await channel.inspectWatchMpdSource(activity!.roomId, activityId, choiceId, signal);
            if (!signal.aborted) setSources(previous => previous && {
              ...previous,
              mpd: previous.mpd.map(({ catalog: _catalog, error: _error, ...rest }) =>
                rest.candidate.id === choiceId ? { ...rest, catalog } : rest),
            });
          })} />}
        {!sources.choices.length && !sources.indexed.length && !sources.mpd.length && <p role="status">{t("watch.forward.none")}</p>}
        {!lone && cancelAction}
      </>}
    <ChannelSettingsError error={failure ?? null} />
  </div>;
}
