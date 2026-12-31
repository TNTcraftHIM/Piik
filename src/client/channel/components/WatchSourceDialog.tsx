import { PrivateWatchPreview } from "./PrivateWatchPreview";
import { WatchEmbedPreview } from "./WatchEmbedPreview";
import { WatchIndexedTrackPicker, WatchMpdSourcePicker } from "./WatchIndexedTrackPicker";
import { defaultIndexedTracks, watchEntry, type WatchOffer } from "../watch-plan";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DisclosureSummary, Btn } from "../../components/living/primitives";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { protectFormComposition } from "../../ui/shortcut-key";
import { sourceActionKey, WatchAddInterrupted, type ChannelController, type SourceTarget } from "../types";
import { directForwardMediaURL } from "../watch-page-media";
import { shareTitleKey, shareTitles } from "../presentation";
import { channelErrorCopy } from "../../ui/error-presentation";
import { ChannelSettingsActions, ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { OpenedPageAddress, PageVideoChoice } from "./OpenedWatchPage";
import { useSettingsAction, type SettingsAction } from "../../ui/use-settings-action";
import { completeWatchURL, hasUnsupportedWatchScheme, readableRoom, watchEntryURL } from "../protocol";
import { MAX_WATCH_URL_BYTES } from "../../../shared/core-limits";
import "./channel-share-control.css";
import { CaptureSourceCard } from "../../components/living/CaptureSourceCard";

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

export function WatchSourceDialog({ channel, roomId, target, address = "", operationOwner, onConnectApp, onOtherSources, onAddInterrupted, onClose }: {
  channel: ChannelController; roomId: string; target: SourceTarget;
  address?: string;
  operationOwner?: object;
  /** Leaves this address to connect the App, where this device has one to connect. */
  onConnectApp?(address: string): void;
  onOtherSources?(): void; onAddInterrupted?(error: WatchAddInterrupted): void; onClose(): void;
}) {
  const { t, lang } = useCopy();
  const [url, setURL] = useState(address), addressForm = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const { error, run: runSettings, clearError } = useSettingsAction(true, operationOwner);
  const run: SettingsAction = (operation, onSuccess) => runSettings(async signal => {
    try { return await operation(signal); }
    catch (error) {
      if (!signal.aborted && error instanceof WatchAddInterrupted) onAddInterrupted?.(error);
      throw error;
    }
  }, onSuccess);
  const replacing = target.kind !== "add";
  const currentWatch = target.kind === "watch" ? channel.state?.watchActivities.find(activity =>
    activity.id === target.id && activity.roomId === roomId && activity.sessionId === channel.sessionId) : undefined;
  const currentName = currentWatch && shareTitles(channel.state, t).get(shareTitleKey("watch", currentWatch.id))?.text;
  const currentPageAvailable = currentWatch?.source.kind === "website" &&
    (currentWatch.source.url || channel.watchPlayers.get(currentWatch.id)?.media.page);
  const page = channel.watchPage(roomId, target);
  const confirmLabel = replacing ? "watch.switchVideo" : "watch.startVideo";
  const preview = channel.watchPreview(roomId, target);
  const closeAfterPublish = () => { if (!channel.watchPreview(roomId, target) && !channel.watchPage(roomId, target)?.watchSources) onClose(); };
  const mediaURL = watchEntryURL(url);
  const validURL = mediaURL !== null;
  const resolvedURL = mediaURL?.href ?? url.trim();
  const unsupportedScheme = !validURL && hasUnsupportedWatchScheme(url);
  const invalidURL = unsupportedScheme || error === "invalid_watch_url";
  const addressKind = mediaURL && watchEntry(mediaURL, channel.pagePlayer);
  // An address that is neither a file nor a supported player may be a webpage, which only the App can open.
  const maybePage = !!mediaURL && !channel.pagePlayer && watchEntry(mediaURL, true) === "page";
  const unplayable = maybePage && error === "watch_media_unplayable";
  const pageHint = !maybePage ? undefined : channel.appConnected ? "watch.pageUnsupported"
    : onConnectApp ? "watch.pageNeedsApp" : unplayable ? "watch.addressUnplayable" : undefined;
  const pageSources = page?.watchSources;
  const sourceCandidate = page?.candidates.find(candidate => candidate.id === pageSources?.candidateId);
  const [sourceDraft, setSourceDraft] = useState<{ pageId: string; candidateId: string; choice: WatchOffer }>();
  const videos = page?.candidates ?? [];
  const videoName = (video: typeof videos[number], index: number) => video.title || t("watch.videoNumber", { number: String(index + 1) });
  const describeChoice = (choice: WatchOffer) => {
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
        const entry = pageSources?.mpd.find(entry => entry.candidate.id === choice.choiceId), catalog = entry?.catalog, tracks = choice.tracks;
        if (tracks && catalog?.sourceId === tracks.sourceId
          && catalog.tracks.some(track => track.id === tracks.videoId && track.kind === "video")
          && (!tracks.audioId || catalog.tracks.some(track => track.id === tracks.audioId && track.kind === "audio"))) {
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
  const stageSource = (choice: WatchOffer) => {
    if (!page || !pageSources) return;
    clearError();
    setSourceDraft({ pageId: page.pageId, candidateId: pageSources.candidateId, choice });
  };
  const pageSourcesHeading = useRef<HTMLHeadingElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (pageSources) pageSourcesHeading.current?.focus();
    else if (!page) addressInput.current?.focus({ preventScroll: true });
  }, [!!page, pageSources?.candidateId, !!preview]);
  const committing = channel.sourceSelectionCommitting(roomId, target);
  const busy = committing || channel.pending.has(sourceActionKey(roomId, target));
  const opening = busy && !committing;
  const [addressAttempt, setAddressAttempt] = useState<{ since: number; retry(): void }>();
  const longWait = useLongWait(useMemo(() => opening ? addressAttempt?.since ?? performance.now() : undefined, [opening, addressAttempt]));
  const retryAddress = opening && longWait ? addressAttempt?.retry : undefined;
  const addressAction = retryAddress ? "common.retry" : addressKind === "page" ? "watch.openPage" : confirmLabel;
  const openAddress = async (signal: AbortSignal) => {
    // Let the cancelled selection release its player and action key before opening the same address again.
    for (;;) {
      let again = false;
      if (addressKind === "direct") setAddressAttempt({ since: performance.now(), retry() {
        if (again || signal.aborted || channel.sourceSelectionCommitting(roomId, target)) return;
        again = true;
        void run(() => channel.cancelScreenSelection(roomId, target));
      } });
      try { return await channel.watchTogether(roomId, target, resolvedURL); }
      catch (error) {
        if (!again || signal.aborted || !(error instanceof DOMException && error.name === "AbortError")) throw error;
      } finally { setAddressAttempt(undefined); }
    }
  };
  useEffect(() => {
    if (currentWatch && channel.pagePlayer && currentPageAvailable && !page && !preview)
      void run(() => channel.chooseCurrentWatchPage(roomId, currentWatch.id));
    // Open the existing page once for this share; choosing another address stays on the address form.
  }, [roomId, currentWatch?.id]);
  const prepareVideo = (id: string) => {
    setSourceDraft(undefined);
    return run(() => channel.selectWatchPage(roomId, target, id));
  };
  // An element-bound source opens its private preview. Other resources stay in this picker.
  const chooseVideo = (id: string) => {
    setSourceDraft(undefined);
    void run(() => channel.startPageWatch(roomId, target, id), closeAfterPublish);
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
  const changeAddress = <Btn icon="arrowLeft" quiet size="compact" title="watch.changeAddress" cap="watch.changeAddress" disabled={busy}
    onClick={() => { void run(async () => {
      setURL(page?.url || url);
      await channel.cancelScreenSelection(roomId, target);
    }); }} />;
  const chooseFile = (file: File | undefined) => {
    if (!file || busy) return;
    void run(() => channel.watchFile(roomId, target, file), outcome => { if (outcome === "started") onClose(); });
  };
  const droppedFile = useEffectEvent(chooseFile);
  const choosing = !page && !preview;
  useLayoutEffect(() => {
    const dialog = fileInput.current?.closest("dialog");
    if (!dialog || !choosing || busy) return;
    // The native backdrop targets its dialog. Other windows and sibling dialogs own their drops.
    const receive = (event: DragEvent) => {
      if (!dialog.open || dialog.inert || event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
      // A drop may target a Text node, and a detached surface has its own DOM realm.
      if (event.composedPath().find(node => "localName" in node && node.localName === "dialog") !== dialog) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (event.type === "drop") droppedFile(event.dataTransfer.files[0]);
    };
    dialog.addEventListener("dragover", receive);
    dialog.addEventListener("drop", receive);
    return () => { dialog.removeEventListener("dragover", receive); dialog.removeEventListener("drop", receive); };
  }, [choosing, busy]);
  const localFile = preview?.localFile;
  // What is wrong with the address stands at its field.
  const failure = invalidURL || unplayable ? undefined : channelErrorCopy(error ?? pageSources?.error);
  const close = () => {
    if (channel.sourceSelectionCommitting(roomId, target)) return;
    if (busy || page || preview) void channel.cancelScreenSelection(roomId, target).catch(() => {});
    onClose();
  };
  return <ChannelSettingsDialog compact className="c3-watch-source-dialog" title={t(replacing ? "watch.switchVideo" : "watch.start")} caption={currentName ? t("watch.currentlySharing", { name: currentName }) : readableRoom(channel.state?.channel.rooms, roomId)?.name} error={failure} onClose={close} closeDisabled={committing}>
    {committing && <p className="c3-share-commit-status" role="status">{joinCompleteSentences(lang, [t(replacing ? "screen.switchingSource" : "screen.startingShare"), t("screen.commitSubmitted")])}</p>}
    {preview?.presentation?.kind === "embed" ? <WatchEmbedPreview media={preview} busy={busy} committing={committing} lead={changeAddress}
      confirmLabel={confirmLabel} onConfirm={() => { void run(() => channel.confirmWatchPreview(roomId, target, preview), onClose); }} onCancel={close}
      onOriginalPage={channel.pagePlayer ? () => { void run(async () => {
        await channel.discardWatchPreview(roomId, target, preview);
        await channel.cancelScreenSelection(roomId, target); await channel.prepareWatchPage(roomId, target, resolvedURL);
    }); } : undefined} /> : preview ? <PrivateWatchPreview media={preview} busy={busy} committing={committing} confirmLabel={confirmLabel}
      sourceName={localFile?.name ?? ((staged && source?.name) || sourceCandidate?.title)}
      otherVideos={otherVideos && <details key={sourceCandidate?.id} className="c3-settings-details">
        <DisclosureSummary>{t("watch.chooseOnCurrentPage")}</DisclosureSummary>{otherVideos}
      </details>}
      onConfirm={() => { void run(() => channel.confirmWatchPreview(roomId, target, preview), onClose); }}
      discardLabel={localFile ? "watch.chooseAnotherVideo" : !page ? "watch.changeAddress" : pageSources ? "watch.browserSource.title" : "watch.chooseAnotherVideo"}
      onUnloaded={page || localFile ? undefined : error => { void run(async () => {
        await channel.cancelScreenSelection(roomId, target);
        throw error;
      }); }} onCancel={close}
      onDiscard={() => { void run(() => page ? channel.discardWatchPreview(roomId, target, preview) : channel.cancelScreenSelection(roomId, target)); }}>
      {localFile && <p>{t("watch.file.sending")}</p>}
      {page?.sharesVideoLink && <p>{t("watch.forward.addressShared")}</p>}</PrivateWatchPreview>
      : page ? <div className="c3-settings-panels c3-external-input">
      <OpenedPageAddress page={page} onFocus={() => channel.focusWatchPage(roomId, target)} />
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
            onConfirm={(tracks, choiceId) => stageSource({ kind: "mpd", choiceId, tracks })} />}
        </details>}
        {otherVideos}
      </> : <>
        <PageVideoChoice videos={videos} busy={busy} onChoose={chooseVideo} />
        {videos.length > 0 && <details className="c3-settings-details">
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
          onClick={() => { if (choice && source) { stageSource(choice); void run(() => channel.selectWatchSource(roomId, target, choice), closeAfterPublish); } }} />}
      </ChannelSettingsActions>
    </div> : <form id={addressForm} className="c3-settings-panels c3-external-input" onSubmit={event => {
      event.preventDefault();
      if (busy) { retryAddress?.(); return; }
      // One address and one press: which kind of address it is, and how it reaches people, is the session's to find out.
      if (mediaURL && resolvedURL !== url) setURL(resolvedURL);
      void run(openAddress, outcome => { if (outcome === "started") onClose(); });
    }} onKeyDownCapture={protectFormComposition}>
      <p>{t("watch.urlHelp")}</p>
      <CaptureSourceCard title={t("watch.file.choose")} description={t("watch.file.help")} action={t("watch.file.choose")}
        icon="arrowUp" disabled={busy} onSelect={() => fileInput.current?.click()} />
      <input ref={fileInput} type="file" accept="video/mp4,video/x-m4v,video/quicktime,video/webm,.mp4,.m4v,.mov,.webm" hidden onChange={event => {
        chooseFile(event.currentTarget.files?.[0]);
        event.currentTarget.value = "";
      }} />
      {channel.pagePlayer && currentPageAvailable && <Btn icon="window" quiet size="compact" title="watch.chooseOnCurrentPage"
        cap="watch.chooseOnCurrentPage" disabled={busy} onClick={() => {
          void run(() => channel.chooseCurrentWatchPage(roomId, currentWatch.id));
        }} />}
      <label className="c3-external-input-field">{t("watch.url")}<span className="lr-input">
        <input ref={addressInput} inputMode="url" dir="ltr" autoCapitalize="none" spellCheck={false} required maxLength={MAX_WATCH_URL_BYTES} value={url} placeholder="https://example.com/video.mp4" disabled={busy}
          aria-invalid={invalidURL || unplayable || undefined} aria-describedby={invalidURL || pageHint ? `${addressForm}-url-note` : undefined}
          onBlur={() => { const completed = completeWatchURL(url); if (completed !== url) setURL(completed); }}
          onChange={event => { clearError(); setURL(event.target.value); }} autoComplete="off" />
      </span></label>
      {invalidURL ? <p id={`${addressForm}-url-note`} className="c3-settings-error" role="alert">{t("client.bookmarks.invalidAddress")}</p>
        : pageHint && <p id={`${addressForm}-url-note`} className={`c3-diagnosis-app${unplayable ? " c3-settings-error" : ""}`} role={unplayable ? "alert" : undefined}>
          {t(pageHint)}{onConnectApp && <>{" "}
            <button type="button" onClick={event => {
              event.currentTarget.closest("dialog")?.close();
              onConnectApp(resolvedURL);
            }}>{t("client.connect.action")}</button></>}
        </p>}
      {opening && <p role="status" className={longWait ? undefined : "visually-hidden"}>{t(longWait ? "common.waitingLong" : "watch.waiting")}</p>}
      <ChannelSettingsActions>
        {onOtherSources && <Btn icon="cast" quiet title="watch.otherSources" cap="watch.otherSources" disabled={busy} onClick={() => {
          close();
          onOtherSources();
        }} />}
        <Btn icon="x" quiet title="common.cancel" cap="common.cancel" disabled={committing} onClick={close} />
        <Btn type="submit" form={addressForm} icon={retryAddress ? "refresh" : "play"} tone="primary"
          title={addressAction} cap={addressAction}
          busy={busy && !retryAddress} disabled={busy ? !retryAddress : !url.trim() || unsupportedScheme} />
      </ChannelSettingsActions>
    </form>}
  </ChannelSettingsDialog>;
}
