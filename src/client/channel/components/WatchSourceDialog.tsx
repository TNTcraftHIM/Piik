import { PrivateWatchPreview } from "./PrivateWatchPreview";
import { WatchEmbedPreview } from "./WatchEmbedPreview";
import { canMoveWatchEmbed, watchEmbed } from "../watch-embed-source";
import { directWatchFormat } from "../../../shared/watch-format";
import { WatchIndexedTrackPicker, WatchMpdSourcePicker } from "./WatchIndexedTrackPicker";
import { defaultIndexedTracks, type WatchOffer } from "../watch-plan";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { DisclosureSummary, Btn } from "../../components/living/primitives";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { protectFormComposition } from "../../ui/shortcut-key";
import { sourceActionKey, WatchAddInterrupted, type ChannelController, type SourceTarget } from "../types";
import { directForwardMediaURL } from "../watch-page-media";
import { shareTitleKey, shareTitles } from "../presentation";
import { formatMediaTime } from "../../media/media-time";
import { channelErrorCopy } from "../../ui/error-presentation";
import { ChannelSettingsActions, ChannelSettingsDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction, type SettingsAction } from "../../ui/use-settings-action";
import { can, completeWatchURL, hasUnsupportedWatchScheme, watchEntryURL } from "../protocol";
import { MAX_WATCH_URL_BYTES } from "../../../shared/core-limits";
import "./channel-share-control.css";
import { CaptureSourceCard } from "../../components/living/CaptureSourceCard";

/** The room page shows one source dialog, opened here or from a published App webpage. */
export function useWatchSourceDialog(cancelSelection: ChannelController["cancelScreenSelection"], selectRoom: (id: string) => void) {
  const [watchSource, setWatchSource] = useState<{ roomId: string; target: SourceTarget; onOtherSources?(): void; restoreFocus?(): void } | null>(null);
  const openWatchSource = (roomId: string, target: SourceTarget, onOtherSources?: () => void, restoreFocus?: () => void) => {
    if (watchSource && sourceActionKey(watchSource.roomId, watchSource.target) !== sourceActionKey(roomId, target))
      void cancelSelection(watchSource.roomId, watchSource.target).catch(() => {});
    setWatchSource({ roomId, target, onOtherSources, restoreFocus });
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
  return { watchSource, setWatchSource, openWatchSource };
}

export function WatchSourceDialog({ channel, roomId, target, initialURL = "", operationOwner, onOtherSources, onAddInterrupted, onClose }: {
  channel: ChannelController; roomId: string; target: SourceTarget | string; initialURL?: string;
  operationOwner?: object;
  onOtherSources?(): void; onAddInterrupted?(error: WatchAddInterrupted): void; onClose(): void;
}) {
  const { t, lang } = useCopy();
  const [url, setURL] = useState(initialURL), addressForm = useId();
  const { error, run: runSettings, clearError } = useSettingsAction(true, operationOwner);
  const activityId = typeof target === "string" ? target : undefined;
  const sourceTarget = typeof target === "string" ? undefined : target;
  const run: SettingsAction = (operation, onSuccess) => runSettings(async signal => {
    try { return await operation(signal); }
    catch (error) {
      if (!signal.aborted && error instanceof WatchAddInterrupted) onAddInterrupted?.(error);
      throw error;
    }
  }, onSuccess);
  const replacing = !!sourceTarget && sourceTarget.kind !== "add";
  const currentWatch = sourceTarget?.kind === "watch" ? channel.state?.watchActivities.find(activity =>
    activity.id === sourceTarget.id && activity.roomId === roomId && activity.sessionId === channel.sessionId) : undefined;
  const currentName = currentWatch && shareTitles(channel.state, t).get(shareTitleKey("watch", currentWatch.id))?.text;
  const currentPageAvailable = currentWatch?.source.kind === "website" &&
    (currentWatch.source.url || channel.watchPlayers.get(currentWatch.id)?.media.page);
  const page = channel.watchPage(roomId, target);
  const confirmLabel = activityId ? "watch.start" : replacing ? "watch.switchVideo" : "watch.startVideo";
  const windowAction = useSettingsAction(!!page, page?.pageId);
  const preview = sourceTarget ? channel.watchPreview(roomId, sourceTarget) : undefined;
  const closeAfterPublish = () => { if (sourceTarget && !channel.watchPreview(roomId, sourceTarget) && !channel.watchPage(roomId, sourceTarget)?.watchSources) onClose(); };
  const mediaURL = watchEntryURL(url);
  const validURL = mediaURL !== null;
  const resolvedURL = mediaURL?.href ?? url.trim();
  const unsupportedScheme = !validURL && hasUnsupportedWatchScheme(url);
  const portableEmbed = canMoveWatchEmbed() && !!watchEmbed(resolvedURL);
  const directFile = validURL && directWatchFormat(mediaURL) !== undefined;
  const addressAction = channel.pagePlayer && validURL && !portableEmbed && !directFile ? "watch.openPage" : confirmLabel;
  const appPageAvailable = channel.appConnected && channel.pagePlayer;
  const pageSources = !activityId ? page?.watchSources : undefined;
  const sourceCandidate = page?.candidates.find(candidate => candidate.id === pageSources?.candidateId);
  /** What the page offers, with a manifest's tracks named by the person instead of taken by default. */
  type SourceChoice = Exclude<WatchOffer, { kind: "mpd" }>
    | { kind: "mpd"; selection: Parameters<ChannelController["selectWatchMpdSource"]>[2] };
  const [sourceDraft, setSourceDraft] = useState<{ pageId: string; candidateId: string; choice: SourceChoice }>();
  const videos = page?.candidates ?? [];
  const videoName = (video: typeof videos[number], index: number) => video.title || t("watch.videoNumber", { number: String(index + 1) });
  const describeChoice = (choice: SourceChoice) => {
    switch (choice.kind) {
      case "current":
        if (pageSources?.currentURL === choice.url)
          return { name: sourceCandidate?.title || t("watch.video"), capability: t("watch.forward.direct") };
        return;
      case "direct":
      case "forward": {
        const entry = pageSources?.choices.find(entry => entry.id === choice.id);
        if (entry) return { name: entry.name || new URL(entry.displayURL).hostname,
          capability: t(choice.kind === "direct" ? "watch.forward.direct" : directForwardMediaURL(entry) ? "watch.forward.originFallback" : "watch.forward.upload") };
        return;
      }
      case "website":
        if (sourceCandidate?.pageURL) return { name: sourceCandidate.title || t("watch.video"), capability: t("watch.browserSource.skip") };
        return;
      case "indexed": {
        const video = pageSources?.indexed.find(entry => entry.candidate.id === choice.videoId && entry.inspection?.metadata.kind === "video");
        if (video && (!choice.audioId || pageSources?.indexed.some(entry => entry.candidate.id === choice.audioId && entry.inspection?.metadata.kind === "audio"))) {
          return { name: video.candidate.name || t("watch.video"), capability: t("watch.forward.upload") };
        }
        return;
      }
      case "mpd": {
        const { sourceId, videoId, audioId } = choice.selection;
        const entry = pageSources?.mpd.find(entry => entry.catalog?.sourceId === sourceId);
        const tracks = entry?.catalog?.tracks;
        if (tracks?.some(track => track.id === videoId && track.kind === "video")
          && (!audioId || tracks.some(track => track.id === audioId && track.kind === "audio"))) {
          return { name: entry?.candidate.name || t("watch.video"), capability: t("watch.forward.upload") };
        }
        return;
      }
    }
  };
  const sourceOptions = (pageSources?.choices ?? []).map(entry => {
    const direct = { kind: "direct", id: entry.id } as const;
    const forward = { kind: "forward", id: entry.id } as const;
    return directForwardMediaURL(entry) ? { preferred: forward, alternate: direct } : { preferred: direct, alternate: forward };
  });
  const website = { kind: "website" } as const;
  const current = pageSources?.currentURL ? { kind: "current", url: pageSources.currentURL } as const : undefined;
  const staged = sourceDraft && sourceDraft.pageId === page?.pageId && sourceDraft.candidateId === pageSources?.candidateId
    ? sourceDraft.choice : undefined;
  const hasTrackChoices = !!(pageSources?.indexed.length || pageSources?.mpd.length);
  const suggestedTracks = pageSources && !sourceOptions.length && !pageSources.mpd.length
    ? defaultIndexedTracks(pageSources.indexed, sourceCandidate?.duration) : undefined;
  const choice = staged ?? current ?? (suggestedTracks ? { kind: "indexed", ...suggestedTracks } as const
    : !hasTrackChoices && sourceOptions.length === 1 ? sourceOptions[0].preferred : undefined);
  const source = choice && describeChoice(choice);
  const selectedOption = choice?.kind === "direct" || choice?.kind === "forward"
    ? sourceOptions.find(option => option.preferred.id === choice.id) : undefined;
  const sourceTitle = sourceCandidate?.title || t("watch.video");
  const stageSource = (choice: SourceChoice) => {
    if (!page || !pageSources) return;
    clearError();
    setSourceDraft({ pageId: page.pageId, candidateId: pageSources.candidateId, choice });
  };
  const commitSource = (choice: SourceChoice) => {
    if (!sourceTarget) return Promise.resolve();
    return choice.kind === "mpd" ? channel.selectWatchMpdSource(roomId, sourceTarget, choice.selection)
      : channel.selectWatchSource(roomId, sourceTarget, choice);
  };
  const pageSourcesHeading = useRef<HTMLHeadingElement>(null);
  const pageInstruction = useRef<HTMLParagraphElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (pageSources) pageSourcesHeading.current?.focus();
    else if (page) pageInstruction.current?.focus();
    else addressInput.current?.focus({ preventScroll: true });
  }, [!!page, pageSources?.candidateId, !!preview]);
  const committing = !!sourceTarget && channel.sourceSelectionCommitting(roomId, sourceTarget);
  const busy = committing || channel.pending.has(sourceTarget ? sourceActionKey(roomId, sourceTarget) : `watch-video:${activityId}`);
  const prepareExistingWatch = () => { void run(() => channel.prepareWatchPage(roomId, target, initialURL)); };
  useEffect(() => {
    if (activityId) prepareExistingWatch();
    else if (currentWatch && appPageAvailable && currentPageAvailable && !page && !preview)
      void run(() => channel.chooseCurrentWatchPage(roomId, currentWatch.id));
    // Open the existing page once for this share; choosing another address stays on the address form.
  }, [roomId, activityId, currentWatch?.id]);
  const prepareVideo = (id: string) => {
    setSourceDraft(undefined);
    return run(() => channel.selectWatchPage(roomId, target, id, "choose-source"));
  };
  // An element-bound source opens its private preview. Other resources stay in this picker.
  const chooseVideo = (id: string) => {
    setSourceDraft(undefined);
    if (sourceTarget) void run(() => channel.startPageWatch(roomId, sourceTarget, id), closeAfterPublish);
    else void run(() => channel.selectWatchPage(roomId, target, id), committed => { if (committed) onClose(); });
  };
  const otherVideos = pageSources && videos.length > 1 && <section className="c3-external-input">
    <h3>{t("watch.chooseAnotherVideo")}</h3>
    <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
      {videos.filter(video => video.id !== sourceCandidate?.id).map(video => {
        const index = videos.indexOf(video);
        return <CaptureSourceCard key={video.id} title={videoName(video, index)}
          action={t("watch.selectVideoNamed", { name: video.title || String(index + 1) })}
          icon="play" disabled={busy} onSelect={() => chooseVideo(video.id)} />;
      })}
    </div>
  </section>;
  const changeAddress = sourceTarget && <Btn icon="arrowLeft" quiet size="compact" title="watch.changeAddress" cap="watch.changeAddress" disabled={busy}
    onClick={() => { void run(async () => {
      setURL(page?.url || url);
      await channel.cancelScreenSelection(roomId, sourceTarget);
    }); }} />;
  const failure = channelErrorCopy(error ?? pageSources?.error);
  const close = () => {
    if (sourceTarget && channel.sourceSelectionCommitting(roomId, sourceTarget)) return;
    if (activityId) channel.cancelWatchPage(activityId);
    else if (sourceTarget && (busy || page || preview)) void channel.cancelScreenSelection(roomId, sourceTarget).catch(() => {});
    onClose();
  };
  return <ChannelSettingsDialog compact className="c3-watch-source-dialog" title={t(replacing ? "watch.switchVideo" : "watch.start")} caption={currentName ? t("watch.currentlySharing", { name: currentName }) : channel.state?.channel.rooms.find(room => room.id === roomId && can(room, "read"))?.name} error={failure} onClose={close} closeDisabled={committing}>
    {committing && <p className="c3-share-commit-status" role="status">{joinCompleteSentences(lang, [t(replacing ? "screen.switchingSource" : "screen.startingShare"), t("screen.commitSubmitted")])}</p>}
    {sourceTarget && preview?.presentation?.kind === "embed" ? <WatchEmbedPreview media={preview} busy={busy}
      confirmLabel={confirmLabel} onConfirm={() => { void run(() => channel.confirmWatchPreview(roomId, sourceTarget, preview), onClose); }} onCancel={close}
      onOriginalPage={appPageAvailable ? () => { void run(async () => {
        await channel.discardWatchPreview(roomId, sourceTarget, preview);
        await channel.cancelScreenSelection(roomId, sourceTarget); await channel.prepareWatchPage(roomId, sourceTarget, resolvedURL);
    }); } : undefined} /> : sourceTarget && preview ? <PrivateWatchPreview media={preview} busy={busy} confirmLabel={confirmLabel}
      sourceName={(staged && source?.name) || sourceCandidate?.title}
      otherVideos={otherVideos && <details key={sourceCandidate?.id} className="c3-settings-details">
        <DisclosureSummary>{t("watch.chooseOnCurrentPage")}</DisclosureSummary>{otherVideos}
      </details>}
      onConfirm={() => { void run(() => channel.confirmWatchPreview(roomId, sourceTarget, preview), onClose); }}
      discardLabel={!page ? "watch.changeAddress" : pageSources ? "watch.browserSource.title" : "watch.chooseAnotherVideo"}
      onDiscard={() => { void run(() => page ? channel.discardWatchPreview(roomId, sourceTarget, preview) : channel.cancelScreenSelection(roomId, sourceTarget)); }}>
      {page?.sharesVideoLink && <p>{t("watch.forward.addressShared")}</p>}</PrivateWatchPreview>
      : page ? <div className="c3-settings-panels c3-external-input">
      <p className="lr-source-option-copy"><small>{t("watch.url")}</small><span>{page.url}</span></p>
      <Btn icon="window" quiet size="compact" title="watch.openedPage" cap="watch.openedPage" onClick={() => { void windowAction.run(() => channel.focusWatchPage(roomId, target)); }} />
      <ChannelSettingsError error={windowAction.error} />
      {pageSources ? <>
        <h3 ref={pageSourcesHeading} tabIndex={-1}>{sourceTitle}</h3>
        {source ? <p className="lr-source-option-copy">{source.name !== sourceTitle && <strong>{source.name}</strong>}<small>{source.capability}</small></p>
          : <p role="status">{t(sourceOptions.length || sourceCandidate?.pageURL || hasTrackChoices ? "watch.browserSource.title" : "watch.waitForVideo")}</p>}
        {(current || sourceOptions.length > 0) && <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
          {current && <CaptureSourceCard title={t("watch.forward.direct")} action={t("watch.forward.direct")} icon="play"
            selected={choice?.kind === "current"} disabled={busy} onSelect={() => stageSource(current)} />}
          {sourceOptions.map(option => {
            const detail = describeChoice(option.preferred);
            if (!detail) return null;
            return <CaptureSourceCard key={option.preferred.id} title={detail.name}
              action={detail.name} icon="play" selected={selectedOption === option}
              disabled={busy} onSelect={() => stageSource(option.preferred)} />;
          })}
        </div>}
        {selectedOption && <details className="c3-settings-details">
          <DisclosureSummary>{t("watch.playbackMethod")}</DisclosureSummary>
          <select className="lr-select" aria-label={t("watch.playbackMethod")} value={choice?.kind} disabled={busy}
            onChange={event => stageSource(event.target.value === selectedOption.preferred.kind ? selectedOption.preferred : selectedOption.alternate)}>
            {[selectedOption.preferred, selectedOption.alternate].map(option =>
              <option key={option.kind} value={option.kind}>{describeChoice(option)?.capability}</option>)}
          </select>
        </details>}
        {sourceCandidate?.pageURL && <CaptureSourceCard title={t("watch.browserSource.skip")} description={t("watch.browserSource.originalHelp")}
          action={t("watch.browserSource.skip")} icon="globe" selected={choice?.kind === "website"}
          disabled={busy} onSelect={() => stageSource(website)} />}
        {hasTrackChoices && <details className="c3-settings-details" open={source ? undefined : true}>
          <DisclosureSummary>{t("watch.forward.trackOptions")}</DisclosureSummary>
          <WatchIndexedTrackPicker choices={pageSources.indexed} onRetry={pageSources.retryIndexed} busy={busy} mainPlayback confirmLabel="watch.useTracks"
            onConfirm={(videoId, audioId) => stageSource({ kind: "indexed", videoId, audioId })} />
          {pageSources.mpd.length > 0 && <WatchMpdSourcePicker choices={pageSources.mpd} busy={busy} mainPlayback confirmLabel="watch.useTracks"
            onInspect={(choiceId, signal) => run(() => channel.inspectWatchMpdSource(roomId, target, choiceId, signal))}
            onConfirm={selection => stageSource({ kind: "mpd", selection })} />}
        </details>}
        {otherVideos}
      </> : <>
        <p ref={pageInstruction} tabIndex={-1}>{t(busy ? "watch.preparingVideo" : videos.length ? "watch.chooseVideo" : "watch.waitForVideo")}</p>
        {videos.length > 0 && <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
          {videos.map((video, index) => <CaptureSourceCard key={video.id} title={videoName(video, index)}
            description={video.duration ? formatMediaTime(video.duration) : undefined}
            action={t("watch.selectVideoNamed", { name: video.title || String(index + 1) })}
            icon="play" disabled={busy} onSelect={() => chooseVideo(video.id)} />)}
        </div>}
        {!activityId && videos.length > 0 && <details className="c3-settings-details">
          <DisclosureSummary>{t("watch.manual")}</DisclosureSummary>
          <p>{t("watch.manualHelp")}</p>
          <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
            {videos.map((video, index) => <CaptureSourceCard key={video.id} title={videoName(video, index)}
              action={t("watch.manualNamed", { name: video.title || String(index + 1) })}
              icon="sliders" disabled={busy} onSelect={() => { void prepareVideo(video.id); }} />)}
          </div>
        </details>}
      </>}
      <ChannelSettingsActions lead={changeAddress}>
        <Btn icon="x" quiet size="compact" title="common.cancel" cap="common.cancel" disabled={committing} onClick={close} />
        {pageSources && <Btn icon="play" tone="primary" size="compact" title={choice?.kind === "website" ? confirmLabel : "screen.localPreview"}
          cap={choice?.kind === "website" ? confirmLabel : "screen.localPreview"} busy={busy} disabled={busy || !source}
          onClick={() => { if (choice && source) { stageSource(choice); void run(() => commitSource(choice), closeAfterPublish); } }} />}
      </ChannelSettingsActions>
    </div> : activityId ? <div className="c3-settings-panels c3-external-input"><p role="status">{busy ? t("watch.openingPage") : t("watch.pageUnavailable")}</p>
      <ChannelSettingsActions>
        <Btn icon="x" quiet title="common.cancel" cap="common.cancel" onClick={close} />
        <Btn icon="refresh" tone="primary" title="common.retry" cap="common.retry" busy={busy} disabled={busy} onClick={prepareExistingWatch} />
      </ChannelSettingsActions></div> : <form id={addressForm} className="c3-settings-panels c3-external-input" onSubmit={event => {
      event.preventDefault();
      // One address and one press: which kind of address it is, and how it reaches people, is the session's to find out.
      if (sourceTarget) {
        if (mediaURL && resolvedURL !== url) setURL(resolvedURL);
        void run(() => channel.watchTogether(roomId, sourceTarget, resolvedURL), outcome => { if (outcome === "started") onClose(); });
      }
    }} onKeyDownCapture={protectFormComposition}>
      <p>{t("watch.urlHelp")}</p>
      {appPageAvailable && currentPageAvailable && <Btn icon="window" quiet size="compact" title="watch.chooseOnCurrentPage"
        cap="watch.chooseOnCurrentPage" disabled={busy} onClick={() => {
          void run(() => channel.chooseCurrentWatchPage(roomId, currentWatch.id));
        }} />}
      <label className="c3-external-input-field">{t("watch.url")}<span className="lr-input">
        <input ref={addressInput} inputMode="url" dir="ltr" autoCapitalize="none" spellCheck={false} required maxLength={MAX_WATCH_URL_BYTES} value={url} placeholder="https://example.com/video.mp4" disabled={busy}
          aria-invalid={unsupportedScheme || undefined} aria-describedby={unsupportedScheme ? `${addressForm}-url-error` : undefined}
          onBlur={() => { const completed = completeWatchURL(url); if (completed !== url) setURL(completed); }}
          onChange={event => setURL(event.target.value)} autoComplete="off" />
      </span></label>
      {unsupportedScheme && <p id={`${addressForm}-url-error`} className="c3-settings-error" role="alert">{t("client.bookmarks.invalidAddress")}</p>}
      {!unsupportedScheme && !channel.pagePlayer && !portableEmbed && !directFile && <p>{t(channel.appConnected ? "watch.pageUnsupported" : "watch.connectApp")}</p>}
      <ChannelSettingsActions>
        {onOtherSources && <Btn icon="cast" quiet title="watch.otherSources" cap="watch.otherSources" disabled={busy} onClick={() => {
          close();
          onOtherSources();
        }} />}
        <Btn icon="x" quiet title="common.cancel" cap="common.cancel" disabled={committing} onClick={close} />
        <Btn type="submit" form={addressForm} icon="play" tone="primary" title={addressAction} cap={addressAction} busy={busy} disabled={busy || !validURL} />
      </ChannelSettingsActions>
    </form>}
  </ChannelSettingsDialog>;
}
