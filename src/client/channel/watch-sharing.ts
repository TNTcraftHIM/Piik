import { directWatchFormat } from "../../shared/watch-format";
import { anySignal, BrowserUpdateRequired } from "../lib/abort-signal";
import { AppPage, type AppPageMediaSelection, type ChannelApp } from "./app-link";
import { ChannelCommandRejected } from "./channel-requests";
import { can, watchMediaSource, type ChannelCommand, type ChannelRequest, type ChannelSnapshot, type WatchByteSource, type WatchFormat, type WatchPlayback, type WatchSource } from "./protocol";
import type { RoomRecovery } from "./room-recovery";
import type { RoomStages } from "./room-stages";
import type { ScreenSharing } from "./screen-sharing";
import type { SourceViewing } from "./source-viewing";
import { releasePreparedWatch, type SourceSelection } from "./stage";
import { sourceActionKey, WatchAddInterrupted, type ChannelActions, type ChannelView, type SourceTarget } from "./types";
import { sameWatchByteSource } from "./watch-bytes";
import { canMoveWatchEmbed, watchEmbed } from "./watch-embed-source";
import { indexedMediaSelection } from "./watch-indexed-source";
import { AppPageMedia, HTMLVideoMedia, prepareWatchFile, waitForWatchMedia, type WatchMedia } from "./watch-media";
import { directForwardMediaURL, observeWatchSources, PageSuppliedMedia, preparePageSuppliedWatchMedia, preparePortableWatchMedia } from "./watch-page-media";
import { PeerTubeMedia } from "./watch-peertube-media";
import type { WatchPlayer } from "./watch-playback";
import { defaultMpdTracks, supportsWatchTrack, watchOffers, type WatchOffer } from "./watch-plan";
import { YouTubeMedia } from "./watch-youtube-media";
import { youtubeStartSeconds } from "./watch-youtube-source";
import { newShareId } from "./share-id";

/** What watch sharing uses from the session, which keeps the connection, the App link, the stages, the screens, room recovery and the view. */
export interface WatchSharingPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  /** The connection now carrying the session: what an older one started leaves the outcome alone. */
  socket(): WebSocket | null;
  app(): ChannelApp | undefined;
  connectApp(signal: AbortSignal): Promise<ChannelApp>;
  stages(): Pick<RoomStages, "stage" | "get" | "player" | "players">;
  viewing(): Pick<SourceViewing, "makeWatchPlayer" | "sound">;
  screens(): Pick<ScreenSharing, "cancelReplacement" | "retireOwned" | "abandonArmed">;
  recovery(): Pick<RoomRecovery, "admit">;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  /** Settles once ready() holds, and fails when the signal aborts, the session closes or the wait runs out. */
  until(ready: () => boolean, signal: AbortSignal): Promise<void>;
  /** begin runs as the command is sent, from when the room may act on it. */
  request: ChannelRequest;
  send(command: ChannelCommand): void;
  subscribe(listener: () => void): () => void;
  /** Ends the player of a watch on this page, without telling the room. */
  retirePlayer(id: string, reason: string): void;
  /** Republishes the local projection of the current state. */
  refreshActivity(): void;
  browseRooms(): void;
  /** Shows the failure in the view, unless it was a cancellation. */
  report(error: unknown): void;
  /** A watch changed, so the view must show it. */
  changed(): void;
}

/**
 * The watch activities this page shares: choosing a source for one, starting it in the room, publishing its playback
 * and the bytes its webpage forwards, readmitting it in the next session and stopping it. It keeps no state of its own:
 * the room's stage holds each source selection and player, and the player ends when the person stops it, its media
 * closes, the room drops it or the session releases it.
 */
export class WatchSharing {
  constructor(private readonly session: WatchSharingPort) {}

  preview = (roomId: string, target: SourceTarget): WatchMedia | undefined => this.session.stages().get(roomId)?.watchPreview(target)?.media;

  prepareFile = (roomId: string, target: SourceTarget, file: File): Promise<"choosing"> =>
    this.session.action(sourceActionKey(roomId, target), async () => {
      const stage = this.session.stages().stage(roomId);
      const selection = stage.selectSource(target, undefined, "file");
      this.session.changed();
      try {
        const media = await prepareWatchFile(file, selection.controller.signal);
        if (!stage.current(selection)) {
          media.close();
          throw new DOMException("Cancelled", "AbortError");
        }
        selection.prepared = { media, source: { kind: "website" } };
        this.keepSound(media, target);
        this.session.changed();
        return "choosing" as const;
      } catch (error) {
        stage.finishSelection(selection, error);
        throw error;
      }
    });

  /** A file belongs to one private player. Only the matching room announcement may supply its bytes. */
  file(roomId: string, id: string, resourceId: string): File | undefined {
    const player = this.session.stages().get(roomId)?.watch(id);
    const source = player?.forwarding.desired;
    if (!player?.owner || player.signal.aborted || !source || source.resourceId !== resourceId ||
      source.sessionId !== this.session.view().sessionId) return;
    const state = this.session.snapshot();
    const room = state?.channel.rooms.find(room => room.id === roomId);
    const activity = state?.watchActivities.find(activity => activity.id === id && activity.roomId === roomId);
    if (room?.available && can(room, "read") && activity?.sessionId === source.sessionId &&
      sameWatchByteSource(source, activity.byteSource)) return player.media.localFile;
  }

  private bindFile(player: WatchPlayer): WatchByteSource {
    const sessionId = this.session.view().sessionId;
    if (!sessionId) throw new Error("disconnected");
    // Within a session the file keeps its ID, so a viewer's player reads on when the activity returns with its room.
    if (player.forwarding.desired?.sessionId === sessionId) return player.forwarding.desired;
    return player.forwarding.desired = { sessionId, resourceId: crypto.randomUUID(), format: "file" };
  }

  /** A replacement starts at the sound the sharer set for what it replaces. */
  private keepSound(media: HTMLVideoMedia, target: SourceTarget): void {
    const sound = target.kind === "add" ? undefined : this.session.viewing().sound(target.id);
    if (!sound) return;
    media.video.volume = Math.min(sound.level, 1);
    media.muted = sound.muted;
  }
  prepareEmbed = (roomId: string, target: SourceTarget, rawURL: string): Promise<void> => this.session.action(sourceActionKey(roomId, target), async () => {
    if (!canMoveWatchEmbed()) throw new Error("watch_media_unsupported");
    const embed = watchEmbed(rawURL);
    if (!embed) throw new Error("invalid_watch_url");
    const selection = this.session.stages().stage(roomId).selectSource(target);
    const media = embed.provider === "youtube"
      ? new YouTubeMedia(embed.id, youtubeStartSeconds(rawURL)) : new PeerTubeMedia(embed.id);
    selection.prepared = {
      media,
      get source(): WatchSource { return { kind: "website", url: media.sourceURL }; },
    };
    this.session.changed();
  });
  start = (roomId: string, target: SourceTarget, rawURL: string): Promise<"started" | "choosing"> => this.session.action(sourceActionKey(roomId, target), async () => {
    const source = watchMediaSource(rawURL);
    const stage = this.session.stages().stage(roomId);
    const selection = stage.selectSource(target);
    this.session.changed();
    let media: HTMLVideoMedia | undefined;
    try {
      media = new HTMLVideoMedia(source.url, directWatchFormat(new URL(source.url)), undefined, true);
      this.keepSound(media, target);
      // The preview opens only for a video the sharer has to check. Until then this attempt owns the media.
      if (await media.resolveDirectPreview(selection.controller.signal)) {
        selection.controller.signal.throwIfAborted();
        selection.prepared = { source, media };
        this.session.changed();
        return "choosing";
      }
    } catch (error) {
      media?.close();
      stage.finishSelection(selection, error);
      throw error;
    }
    await this.commit(roomId, source, media, selection);
    return "started";
  });
  preparePage = (roomId: string, target: SourceTarget, rawURL: string): Promise<void> => {
    return this.session.action(sourceActionKey(roomId, target), async () => {
      const url = watchMediaSource(rawURL).url;
      const stage = this.session.stages().stage(roomId);

      const selection = stage.selectSource(target);
      this.session.changed();
      try {
        const app = await this.session.connectApp(selection.controller.signal);
        selection.controller.signal.throwIfAborted();
        await stage.openPage(selection, app, url);
        this.session.changed();
      } catch (error) { stage.finishSelection(selection, error); throw error; }
    });
  }
  chooseCurrentPage = async (roomId: string, id: string): Promise<void> => {
    const page = this.session.stages().get(roomId)?.watch(id)?.media.page;
    if (page instanceof AppPage) return this.borrowWatchPage(roomId, id, page);
    const source = this.session.view().state?.watchActivities.find(activity => activity.roomId === roomId && activity.id === id)?.source;
    if (source?.kind !== "website" || !source.url) throw new Error("watch_page_unavailable");
    await this.preparePage(roomId, { kind: "watch", id }, source.url);
  };
  private borrowWatchPage(roomId: string, id: string, page: AppPage): void {
    this.session.stages().stage(roomId).selectSource({ kind: "watch", id }, page);
    this.session.changed();
  }
  page = (roomId: string, target: SourceTarget): ReturnType<ChannelActions["watchPage"]> => {
    const selection = this.session.stages().get(roomId)?.sourceSelection(target), page = selection?.page;
    const source = this.session.stages().get(roomId)?.watchPreview(target)?.source;
    return page ? { pageId: page.id, url: page.url, candidates: page.candidates, watchSources: selection?.watchSources,
      sharesVideoLink: source?.kind === "website" && !!source.mediaUrl } : undefined;
  };
  /** Selects one of the opened page's videos and finds what it can be shared from. */
  selectPage = (roomId: string, target: SourceTarget, candidateId: string): Promise<void> =>
    this.session.action(sourceActionKey(roomId, target), () => this.selectPageCandidate(roomId, target, candidateId));
  private async selectPageCandidate(roomId: string, target: SourceTarget, candidateId: string, deferIndexed = false): Promise<void> {
    const selection = this.session.stages().get(roomId)?.sourceSelection(target), page = selection?.page;
    if (!selection || !page?.candidates.some(value => value.id === candidateId)) throw new Error("watch_page_unavailable");
    if (selection.prepared) await releasePreparedWatch(selection);
    selection.controller.signal.throwIfAborted();
    selection.discovery?.unsubscribe();
    delete selection.discovery;
    delete selection.watchSources;
    if (selection.borrowed) {
      if (selection.pendingCandidateId && selection.pendingCandidateId !== candidateId) await page.stopMedia(selection.pendingCandidateId);
      selection.pendingCandidateId = candidateId;
    } else await page.select(candidateId, false);
    selection.controller.signal.throwIfAborted();
    if (!page.candidates.some(value => value.id === candidateId)) throw new Error("watch_page_unavailable");
    await waitForWatchMedia({ read: () => page.read(selection.pendingCandidateId), listen: listener => page.listen(listener, selection.pendingCandidateId) }, selection.controller.signal);
    selection.controller.signal.throwIfAborted();
    const watchSources: NonNullable<SourceSelection["watchSources"]> = selection.watchSources = { candidateId, choices: [], indexed: [], mpd: [] };
    this.session.changed();
    const discovery = selection.discovery = observeWatchSources(page, selection.controller.signal, sources => {
      Object.assign(watchSources, sources);
      if (!sources.error) delete watchSources.error;
      this.session.changed();
    }, selection.pendingCandidateId, { deferIndexed });
    await discovery.ready;
  }
  /** Preview the selected element's source, or leave its frame resources available for a choice. */
  startPage = (roomId: string, target: SourceTarget, candidateId: string): Promise<void> => this.session.action(sourceActionKey(roomId, target), async () => {
    const selection = this.session.stages().get(roomId)?.sourceSelection(target);
    await this.selectPageCandidate(roomId, target, candidateId, true);
    selection?.controller.signal.throwIfAborted();
    const sources = selection?.watchSources;
    if (!selection?.page || !sources) throw new Error("watch_page_unavailable");
    let failure: unknown = new Error("watch_source_unavailable");
    const offers = watchOffers(sources);
    if (!offers.length) return;
    for (const offer of offers) {
      try { return await this.commitWatchOffer(roomId, target, offer); }
      catch (error) {
        // A room refusal leaves the picker available for an explicit retry.
        if (error instanceof ChannelCommandRejected) {
          if (this.session.stages().get(roomId)?.current(selection)) {
            void selection.discovery?.ensureIndexed().catch(() => {});
          }
          throw error;
        }
        if (error instanceof BrowserUpdateRequired
          || !this.session.stages().get(roomId)?.current(selection)) throw error;
        failure = error;
      }
    }
    if (this.session.stages().get(roomId)?.current(selection)) {
      await selection.discovery?.ensureIndexed().catch(() => {});
    }
    throw failure;
  });
  /** Commits one thing the selected webpage can offer. A rejection before the room is asked leaves the selection for another offer. */
  private async commitWatchOffer(roomId: string, target: SourceTarget, offer: WatchOffer): Promise<void> {
    const selection = this.session.stages().get(roomId)?.sourceSelection(target), page = selection?.page, sources = selection?.watchSources;
    if (!selection || !page || !sources || !page.candidates.some(value => value.id === sources.candidateId)) throw new Error("watch_page_unavailable");
    const signal = selection.controller.signal, candidateId = selection.pendingCandidateId;
    signal.throwIfAborted();
    if (selection.prepared) await releasePreparedWatch(selection);
    signal.throwIfAborted();
    switch (offer.kind) {
      case "website": return this.commitOriginalPageWatch(roomId, page, selection, sources.candidateId);
      case "current":
        if (sources.currentURL !== offer.url) throw new Error("watch_source_unavailable");
        return this.preparePortableWatch(page, selection, offer.url);
      case "direct":
      case "forward": {
        const choice = sources.choices.find(value => value.id === offer.id);
        if (!choice) throw new Error("watch_page_unavailable");
        if (offer.kind === "direct") return this.preparePortableWatch(page, selection, choice.displayURL, choice.format);
        const source = await page.prepareMedia(offer.id, signal, candidateId);
        return this.preparePageSuppliedWatch(page, selection, source, source.format === choice.format ? directForwardMediaURL(choice) : undefined);
      }
      case "indexed": {
        const video = sources.indexed.find(value => value.candidate.id === offer.videoId)?.inspection;
        const audio = offer.audioId ? sources.indexed.find(value => value.candidate.id === offer.audioId)?.inspection : undefined;
        if (!video || offer.audioId && !audio) throw new Error("watch_indexed_unsupported");
        return this.preparePageSuppliedWatch(page, selection, await page.prepareMedia(indexedMediaSelection(video, audio), signal, candidateId));
      }
      case "mpd": {
        if (offer.tracks) {
          // Opening another manifest ends the one these tracks were chosen from.
          const opened = sources.mpd.find(value => value.candidate.id === offer.choiceId)?.catalog;
          if (opened?.sourceId !== offer.tracks.sourceId) throw new Error("watch_page_unavailable");
          return this.preparePageSuppliedWatch(page, selection, await page.prepareMedia(offer.tracks, signal, candidateId));
        }
        const catalog = await page.inspectMpd(offer.choiceId, signal, candidateId);
        signal.throwIfAborted();
        // The sharer's own picture plays first, so a track this browser cannot play is never the default.
        const tracks = defaultMpdTracks(catalog, supportsWatchTrack);
        if (!tracks) throw new Error("watch_media_unsupported");
        return this.preparePageSuppliedWatch(page, selection, await page.prepareMedia({ ...tracks, automatic: true }, signal, candidateId));
      }
    }
  }
  /** Commits the source a person chose among what the selected webpage offers. */
  selectSource = (roomId: string, target: SourceTarget, offer: WatchOffer): Promise<void> => this.session.action(sourceActionKey(roomId, target),
    () => this.commitWatchOffer(roomId, target, offer));
  private async commitOriginalPageWatch(roomId: string, page: AppPage, selection: SourceSelection, candidateId: string): Promise<void> {
    const confirmPage = () => page.select(candidateId, true);
    if (!selection.borrowed) {
      await confirmPage();
      selection.controller.signal.throwIfAborted();
    }
    const url = page.candidatePageURL(candidateId);
    if (!url) throw new Error("watch_page_unavailable");
    const media = new AppPageMedia(page, candidateId, page.hold());
    await this.commit(roomId, { kind: "website", url }, media, selection, undefined, selection.borrowed ? confirmPage : undefined);
  }
  private watchPageSource(page: AppPage, candidateId?: string, mediaUrl?: string): WatchSource {
    const url = page.candidatePageURL(candidateId);
    return { kind: "website", ...(url && { url }), ...(mediaUrl && { mediaUrl }) };
  }
  private async preparePortableWatch(page: AppPage, selection: SourceSelection, url: string, format?: WatchFormat): Promise<void> {
    const source = this.watchPageSource(page, selection.pendingCandidateId, url);
    const media = await preparePortableWatchMedia(page, url, selection.controller.signal, format, selection.pendingCandidateId);
    this.keepSound(media, selection.target);
    selection.prepared = { source, media };
  }
  /** Opens one of the selected webpage's manifests, so its tracks can be chosen. */
  inspectMpdSource = (roomId: string, target: SourceTarget, choiceId: string, signal: AbortSignal): Promise<void> => this.session.action(sourceActionKey(roomId, target), async () => {
    const discovery = this.session.stages().get(roomId)?.sourceSelection(target)?.discovery;
    if (!discovery) throw new Error("watch_page_unavailable");
    await discovery.inspectMpd(choiceId, signal);
  });
  private async preparePageSuppliedWatch(page: AppPage, selection: SourceSelection, byteSource: WatchByteSource, mediaUrl?: string): Promise<void> {
    const candidateId = selection.pendingCandidateId;
    const source = this.watchPageSource(page, candidateId, mediaUrl);
    const media = await preparePageSuppliedWatchMedia(page, byteSource, selection.controller.signal, candidateId).catch(async error => {
      if (!(error instanceof BrowserUpdateRequired)) await selection.discovery?.refresh().catch(() => {});
      throw error;
    });
    this.keepSound(media, selection.target);
    selection.prepared = { source, media };
  }

  discardPreview = (roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void> => this.session.action(sourceActionKey(roomId, target), async () => {
    const selection = this.session.stages().get(roomId)?.sourceSelection(target);
    if (!selection || selection.prepared?.media !== preview) throw new Error("watch_source_unavailable");
    await releasePreparedWatch(selection);
    if (this.session.stages().get(roomId)?.current(selection)) {
      // A cancelled candidate loses its source IDs. The active page owns its own catalog.
      if (preview.retainedByteSource && selection.pendingCandidateId)
        await selection.discovery?.refresh({ includeIndexed: true }).catch(() => {});
      else void selection.discovery?.ensureIndexed().catch(() => {});
    }
  });

  confirmPreview = (roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void> => this.session.action(sourceActionKey(roomId, target), async () => {
    const selection = this.session.stages().get(roomId)?.sourceSelection(target), prepared = selection?.prepared;
    if (!selection || !prepared || prepared.media !== preview) throw new Error("watch_source_unavailable");
    if (preview instanceof HTMLVideoMedia && preview.needsFinitePreview && !preview.hasSeekableTimeline())
      throw new Error("watch_source_inspection_unavailable");
    await preview.ready(selection.controller.signal);
    await preview.patch({ paused: true });
    selection.controller.signal.throwIfAborted();
    await this.publishPreparedWatch(roomId, selection, prepared.source, preview);
  });

  private async publishPreparedWatch(roomId: string, selection: SourceSelection, source: WatchSource, media: WatchMedia): Promise<void> {
    const candidateId = selection.pendingCandidateId, page = selection.page!, byteSource = media.retainedByteSource;
    const confirmPage = candidateId && byteSource ? async () => {
      await page.select(candidateId, false, byteSource.resourceId);
      delete selection.pendingCandidateId;
      await page.patch({ paused: true }, candidateId);
    } : undefined;
    await this.commit(roomId, source, media, selection, byteSource, confirmPage);
  }
  focusPage = async (roomId: string, target: SourceTarget): Promise<void> => {
    await this.session.stages().get(roomId)?.sourceSelection(target)?.page?.focus();
  };
  mediaChoices: ChannelActions["watchMediaChoices"] = (id, signal, onChange) => this.session.action(`watch-source:${id}`, async () => {
    const player = this.session.stages().player(id), media = player?.media;
    if (!player?.owner || !(media?.page instanceof AppPage) || media.retainedByteSource) throw new Error("watch_page_unavailable");
    const observer = observeWatchSources(media.page, anySignal([signal, player.signal]), onChange);
    await observer.ready;
    return { inspectMpd: (choiceId, cancel) => this.session.action(`watch-source:${id}`, () => observer.inspectMpd(choiceId, cancel)) };
  });
  private watchProviderOnline(sessionId: string): boolean {
    return this.session.snapshot()?.sessions.some(endpoint =>
      endpoint.id === sessionId && endpoint.online && endpoint.userId === this.session.view().self?.id) === true;
  }

  private sameWatchResource<T extends Pick<WatchByteSource, "resourceId" | "format">>(selected: WatchByteSource, actual: T | null): actual is T {
    return selected.resourceId === actual?.resourceId && selected.format === actual.format;
  }

  async reconcileBytes(id: string, player: WatchPlayer): Promise<void> {
    const { media } = player;
    const page = media.page, socket = this.session.socket();
    if (!(page instanceof AppPage)) return;
    const activity = () => this.session.snapshot()?.watchActivities.find(value => value.id === id && value.sessionId === this.session.view().sessionId);
    const key = `watch-source:${id}`;
    const current = () => this.session.socket() === socket && this.session.stages().player(id) === player && !player.signal.aborted &&
      !!activity();
    while (current()) {
      while (current() && this.session.pending(key))
        await this.session.until(() => !current() || !this.session.pending(key), player.signal);
      if (!current()) return;
      const declared = activity()?.byteSource;
      const desired = player.forwarding.desired;
      const selected = desired ?? media.retainedByteSource;
      if (!selected && !declared) return;
      const sources = media instanceof PageSuppliedMedia || page.selectedCandidateId
        ? await page.mediaSources(undefined, player.signal) : null;
      const actual = sources?.byteSource ?? null;
      const grant = activity()?.byteSource;
      if (!current() || player.forwarding.desired !== desired ||
        (declared ? !sameWatchByteSource(declared, grant) : grant)) return;
      if (this.session.pending(key)) continue;
      const matching = selected && this.sameWatchResource(selected, actual) ? actual : null;
      const provider = matching && this.watchProviderOnline(matching.sessionId) ? matching : null;
      if (provider && media instanceof PageSuppliedMedia) media.updateProvider(provider);
      const retired = desired && !(media instanceof PageSuppliedMedia) && !this.sameWatchResource(desired, sources?.reader ?? null);
      if (retired) delete player.forwarding.desired;
      const next = desired && !retired ? provider : null;
      if (!retired && (next ? sameWatchByteSource(next, declared) : !declared)) return;
      await this.session.action(key, async () => {
        try {
          if (declared || next) await this.session.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: next },
            { signal: player.signal });
        } finally {
          if (retired && actual && this.session.stages().player(id) === player) await page.stopMedia();
        }
      });
      return;
    }
  }
  setByteSource = (id: string, selection: AppPageMediaSelection | null, signal = new AbortController().signal): Promise<void> => this.session.action(`watch-source:${id}`, async () => {
    const player = this.session.stages().player(id), media = player?.media;
    if (!player?.owner || !(media?.page instanceof AppPage)) throw new Error("watch_page_unavailable");
    const page = media.page;
    if (selection === null) {
      delete player.forwarding.desired;
      try {
        if (!this.session.stages().get(player.roomId)?.watchReadmission(player) ||
          this.session.snapshot()?.watchActivities.some(activity => activity.id === id && activity.sessionId === this.session.view().sessionId))
          await this.session.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: null });
      } finally {
        // Remote forwarding can stop while the main player still uses the local reader.
        if (!(media instanceof PageSuppliedMedia) && this.session.stages().player(id) === player) await page.stopMedia();
      }
      return;
    }
    if (media instanceof PageSuppliedMedia) {
      signal.throwIfAborted();
      if (selection !== media.retainedByteSource.resourceId) throw new Error("watch_page_unavailable");
      const actual = (await page.mediaSources(undefined, anySignal([signal, player.signal]))).byteSource;
      if (this.session.stages().player(id) !== player) throw new DOMException("Cancelled", "AbortError");
      signal.throwIfAborted();
      if (!this.sameWatchResource(media.retainedByteSource, actual) || !this.watchProviderOnline(actual.sessionId))
        throw new Error("watch_provider_unavailable");
      await this.session.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: actual });
      const current = this.session.stages().player(id);
      if (current?.forwarding === player.forwarding && current.media instanceof PageSuppliedMedia) {
        current.media.updateProvider(actual);
        current.forwarding.desired = actual;
      }
      return;
    }
    if (player.forwarding.desired || this.session.view().state?.watchActivities.find(activity => activity.id === id)?.byteSource)
      throw new Error("watch_source_already_active");
    let submitted = false;
    try {
      const byteSource = await page.prepareMedia(selection, signal);
      signal.throwIfAborted();
      if (this.session.stages().player(id) !== player) throw new DOMException("Cancelled", "AbortError");
      submitted = true;
      await this.session.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource });
      if (this.session.stages().player(id) === player) player.forwarding.desired = byteSource;
    } catch (error) {
      if (error instanceof BrowserUpdateRequired || this.session.stages().player(id) !== player) throw error;
      await page.stopMedia().catch(() => {});
      if (!submitted) throw error;
      try { await this.session.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: null }); }
      catch { /* The next welcome reconciles the actual reader with room authority. */ }
      throw error;
    }
  });
  private async commit(roomId: string, source: WatchSource, media: WatchMedia, selection: SourceSelection, byteSource?: WatchByteSource, confirmPage?: () => Promise<void>): Promise<void> {
    const stage = this.session.stages().get(roomId);
    if (!stage) {
      media.close();
      throw new DOMException("Cancelled", "AbortError");
    }
    const current = () => stage.current(selection);
    const id = selection.target.kind === "add" ? selection.target.id : newShareId();
    const player = this.session.viewing().makeWatchPlayer(id, roomId, true, media, source.kind, "direct");
    const candidate = stage.adoptHostWatch(selection, id, player);
    let canRetry = true;
    let committed = false;
    let startSocket: WebSocket | null = null;
    try {
      await player.ready(selection.controller.signal);
      const initial = await media.read();
      if (media instanceof HTMLVideoMedia && media.needsFinitePreview && !media.hasSeekableTimeline(initial.position))
        throw new Error("watch_source_inspection_unavailable");
      stage.installHostWatch(candidate);
      if (media.localFile) byteSource = this.bindFile(player);
      this.session.changed();
      const replaceId = selection.target.kind === "watch" ? selection.target.id : undefined;
      canRetry = false;
      const start = performance.now();
      const { serverTime } = await this.session.request({ type: "start_watch", roomId, id, source, ...(replaceId ? { replaceId } : {}), ...(byteSource ? { byteSource } : {}),
        playback: { timeline: initial.live ? "program" : "media", position: initial.position, paused: true, rate: initial.rate, anchorTime: 0 } },
        { signal: selection.controller.signal, begin: () => { startSocket = this.session.socket(); } }).catch(error => {
        canRetry = error instanceof ChannelCommandRejected;
        if (canRetry) startSocket = null;
        throw error;
      });
      player.calibrate(serverTime, start);
      if (!current() || this.session.stages().player(id) !== player) throw new DOMException("Cancelled", "AbortError");
      if (replaceId) {
        this.session.retirePlayer(replaceId, "watch-replacement");
        const armed = this.session.stages().get(roomId)?.screenFor(selection.target);
        if (armed?.armedTarget) await this.session.screens().abandonArmed(armed);
      }
      const screen = selection.target.kind === "screen" ? this.session.stages().get(roomId)?.screens.get(selection.target.id) : undefined;
      if (screen && (screen.browser || this.session.app()?.screens.has(screen.id))) {
        await this.session.screens().retireOwned(screen.id, id);
      }
      let sourceUnavailable = false;
      try {
        await confirmPage?.();
      } catch (error) {
        if (!current() || this.session.stages().player(id) !== player || player.signal.aborted)
          throw new DOMException("Cancelled", "AbortError");
        const code = error instanceof Error ? error.message : "";
        if (!replaceId || !selection.borrowed || !(media instanceof AppPageMedia) || this.session.socket() !== startSocket
          || (code !== "page_candidate_unavailable" && code !== "watch_source_unavailable" && player.error !== "watch_source_unavailable")) throw error;
        // The Room already committed this paused activity. Keep the page for another selection.
        player.sourceUnavailable({ ...initial, paused: true });
        sourceUnavailable = true;
      }
      stage.confirmHostWatch(candidate);
      committed = true;
      player.forwarding.desired = byteSource;
      if (media instanceof PageSuppliedMedia) void media.page.hide().catch(() => {});
      this.activate(id, player);
      this.session.changed();
      if (sourceUnavailable) {
        this.session.browseRooms();
        throw new Error("watch_source_unavailable");
      }
      if (media.presentation?.kind === "video") await player.play();
      else await player.publish();
      this.session.browseRooms();
      try {
        await media.waitForPresentation?.(selection.controller.signal);
        // Confirming a preview paused it. A file was started above; an embed is started here, once shown.
        if (media.presentation?.kind === "embed" && this.session.stages().player(id) === player) void player.start();
      }
      catch {
        if (this.session.stages().player(id) === player) {
          player.error = "watch_media_failed";
          this.session.changed();
        }
      }
    } catch (error) {
      stage.failSelection(selection, error);
      if (startSocket && !committed && !canRetry && selection.target.kind === "add")
        throw new WatchAddInterrupted(selection.target, error);
      throw error;
    } finally {
      if (committed) stage.finishSelection(selection);
      else {
        const release = stage.releaseHostWatch(candidate, canRetry);
        // Once submitted, this selection owns rollback. A replacement socket
        // reconciles orphaned activities when the room projects them.
        if (!player.stopRequested && startSocket && this.session.socket() === startSocket) this.session.send({ type: "stop_watch", roomId, id });
        await release;
      }
    }
  }
  stop = (id: string): Promise<void> =>
    this.session.action(`stop:${id}`, async () => {
      const cancelling = this.session.screens().cancelReplacement({ kind: "watch", id });
      await Promise.all([cancelling, this.stopResource(id, "stop-requested")]);
    });

  async stopResource(id: string, reason: "stop-requested" | "media-closed"): Promise<void> {
    const player = this.session.stages().player(id);
    if (!player?.owner) {
      if (player || reason !== "stop-requested" || this.session.view().connection !== "connected") return;
      const activity = this.session.snapshot()?.watchActivities.find(value => value.id === id && value.sessionId === this.session.view().sessionId);
      if (activity) await this.session.request({ type: "stop_watch", roomId: activity.roomId, id });
      return;
    }
    const pending = this.session.stages().get(player.roomId)?.watchReadmission(player);
    const canStop = this.session.view().connection === "connected" && (!pending || pending.submitted?.() ||
      this.session.snapshot()?.watchActivities.some(activity => activity.id === id && activity.sessionId === this.session.view().sessionId));
    if (canStop) player.stopRequested = true;
    this.session.retirePlayer(id, reason);
    this.session.refreshActivity();
    this.session.browseRooms();
    if (canStop) await this.session.request({ type: "stop_watch", roomId: player.roomId, id });
  }
  setPlayback = (id: string, patch: Partial<Pick<WatchPlayback, "paused" | "position" | "rate">>): Promise<void> => {
    const player = this.session.stages().player(id);
    if (!player?.owner) return Promise.reject(new Error("not_watch_owner"));
    return player.serialize(async () => {
      if (this.session.stages().player(id) !== player) return;
      await player.editPlayback(patch);
    });
  };
  pendingOwned(): NonNullable<ChannelView["pendingOwnedWatches"]> {
    const sessionId = this.session.view().sessionId;
    if (!sessionId) return [];
    return [...this.session.stages().players()].flatMap(([id, player]) => {
      const pending = this.session.stages().get(player.roomId)?.watchReadmission(player);
      if (!pending) return [];
      const { id: previousId, roomId, userId, source, playback } = pending.previous;
      return [{ id, predecessor: { kind: "watch", id: previousId }, roomId, userId, sessionId, source, playback }];
    });
  }

  readmit(rooms?: ReadonlySet<string>): void {
    for (const [id, player] of this.session.stages().players()) {
      if (rooms && !rooms.has(player.roomId)) continue;
      const stage = this.session.stages().get(player.roomId)!;
      const pending = stage.watchReadmission(player);
      if (!pending) continue;
      const signal = pending.lifetime.signal;
      const { previous } = pending;
      const source = previous.source;
      const roomId = player.roomId;
      void this.session.recovery().admit(roomId, signal, async current => {
        const playback = await player.sample();
        signal.throwIfAborted();
        if (!current()) return;
        const start = performance.now();
        const byteSource = player.media.localFile ? this.bindFile(player) : undefined;
        const { serverTime } = await this.session.request({ type: "start_watch", roomId, id, source, previousId: previous.id, playback,
          ...(byteSource && { byteSource }) },
          { signal, begin: () => { pending.submitted = current; } });
        if (!signal.aborted) player.calibrate(serverTime, start);
      }).then(() => {
        if (signal.aborted || this.session.stages().player(id) !== player) return;
        stage.confirmWatchReadmission(player, id);
        this.activate(id, player);
        this.session.changed();
        void player.publish().catch(() => {});
      }, error => {
        if (signal.aborted || this.session.stages().player(id) !== player) return;
        stage.retireWatch(id, "start-cancelled");
        this.session.report(error);
        this.session.refreshActivity();
      });
    }
  }
  activate(id: string, player: WatchPlayer): void {
    player.reportListening();
    const page = player.media.page;
    let releaseRegistration: (() => void) | undefined;
    if (page instanceof AppPage) {
      if (!page.onSharePicker) page.setShareUsage(true);
      const onSharePicker = page.onSharePicker = () => {
        const activity = this.session.view().state?.watchActivities.find(value => value.id === id && value.sessionId === this.session.view().sessionId);
        if (!activity || this.session.stages().player(id) !== player || !player.owner || player.signal.aborted
          || this.session.stages().get(player.roomId)?.selectionFor({ kind: "watch", id })) return;
        this.borrowWatchPage(player.roomId, id, page);
        window.dispatchEvent(new CustomEvent("piik-watch-source-picker", { detail: { roomId: player.roomId, activityId: id } }));
      };
      const reconcile = () => {
        if (this.session.stages().player(id) === player && this.session.view().connection === "connected")
          void this.reconcileBytes(id, player).catch(() => {});
      };
      const release = page.listenMediaSources(reconcile);
      let previous = this.session.snapshot();
      const publicationChanged = () => {
        const state = this.session.snapshot(), before = previous;
        if (state === before) return;
        previous = state;
        const activity = state?.watchActivities.find(value => value.id === id);
        if (!activity) return;
        const prior = before?.watchActivities.find(value => value.id === id);
        const declared = prior?.byteSource;
        const providers = (snapshot: typeof state) => snapshot?.sessions.filter(endpoint => endpoint.online && endpoint.userId === this.session.view().self?.id) ?? [];
        const old = providers(before), next = providers(state);
        if (!prior || (declared ? !sameWatchByteSource(declared, activity.byteSource) : activity.byteSource) ||
          old.length !== next.length || next.some(endpoint => !old.some(prior => prior.id === endpoint.id))) reconcile();
      };
      const unsubscribe = this.session.subscribe(publicationChanged);
      releaseRegistration = () => {
        if (page.onSharePicker === onSharePicker) {
          delete page.onSharePicker;
          page.setShareUsage(false);
        }
        release(); unsubscribe();
      };
      reconcile();
    }
    player.activate(async playback => {
      if (this.session.stages().player(id) !== player || this.session.view().connection !== "connected") return "skipped";
      await this.session.request({ type: "update_watch", roomId: player.roomId, id, playback });
    }, releaseRegistration);
  }
}
