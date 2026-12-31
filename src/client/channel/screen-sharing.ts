import { U32_MAX } from "../../shared/core-limits";
import { loadCameraPreviews, type CameraPreview } from "../media/camera-previews";
import { browserCaptureDevices } from "../media/capture-devices";
import type { HostAudio } from "../media/host-audio";
import { screenVideoSettings, type BrowserCaptureSource, type QualityProfile } from "../media/quality";
import type { NativeCaptureSelection } from "../native/capture-selection";
import { captureCodec, type EncodingExecution, type NativeCaptureTarget } from "../native/wire";
import { floorVideoCodecs, sendableBetterVideoCodecs, supportsH264Receive, type BrowserVideoCodecMode, type BrowserVideoCodecPreference } from "../webrtc/video-codec";
import { appliedCaptureCodec, type AppCapture, type ChannelApp, type ChannelRemoteControlState, type NativeCaptureRebound, type NativeCaptureSources, type NativeExternalInputState } from "./app-link";
import { readableRoom, type ChannelCommand, type ChannelRequest, type ChannelSnapshot, type ScreenSource } from "./protocol";
import type { RoomStages } from "./room-stages";
import type { SourceViewing } from "./source-viewing";
import type { BrowserPublication, ScreenShare, SourceSelection } from "./stage";
import { sourceActionKey, type ChannelView, type SourceMicrophoneSettings, type SourceTarget } from "./types";
import { newShareId } from "./share-id";

/** What screen sharing uses from the session, which keeps the connection, the App link, the stages, the watches and the view. */
export interface ScreenSharingPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  app(): ChannelApp | undefined;
  closed(): boolean;
  connectApp(signal: AbortSignal | undefined): Promise<ChannelApp>;
  stages(): Pick<RoomStages, "stage" | "get" | "values" | "screenStage" | "screenToStop" | "watchStage" | "screenDefaults"
    | "forgetInactiveScreen" | "sourceSelectionCommitting">;
  viewing(): Pick<SourceViewing, "isWatching" | "retire" | "left">;
  /** Shows a screen's picture on this page. */
  watch(id: string, roomId: string, signal: AbortSignal): Promise<void>;
  /** Ends the player of the watch a screen replaced, without telling the room. */
  retirePlayer(id: string, reason: "screen-replacement"): void;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Hands the page a failure nobody waits for. The next start of the same work takes the notice away. */
  background(key: string, work: Promise<unknown>, stillWanted?: () => boolean): void;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  request: ChannelRequest;
  send(command: ChannelCommand): void;
  subscribe(listener: () => void): () => void;
  /** Aborts when the session releases its media. */
  lifetime(): AbortSignal;
  /** Records the App's endpoint as this machine's, so its screens count as local. */
  localEndpoint(app: ChannelApp, sessionId: string): void;
  /** Rethrows a publish error, first withdrawing the screen if the room may hold it from a lost reply. */
  withdrawLost(error: unknown, roomId: string, id: string): never;
  /** Republishes the local projection of the current state. */
  refreshActivity(): void;
  patch(patch: Partial<Pick<ChannelView, "remoteControls" | "error">>): void;
  /** A share changed, so the view must show it. */
  changed(): void;
}

/**
 * Starts, replaces and stops the screens this page shares, as Browser captures, App captures or external inputs.
 * It owns the permits its pickers hold for external inputs and what it knows of the App captures it started, the native
 * shares; the App link owns the captures and the stages own each screen's row. The session's release ends the permits
 * and stops the App captures other than native shares, and closing the App link ends both.
 */
export class ScreenSharing {
  /** Kept with the App's own entry, so it ends, moves and is replaced with the capture. */
  private readonly started = new WeakMap<AppCapture, {
    roomId: string;
    roomName: string;
    title: string;
    share: ScreenShare;
    sessionId: string;
    /** The App put it back under its present id after the room was away. */
    returned?: true;
  }>();

  constructor(private readonly session: ScreenSharingPort) {}

  private nativeShare(id: string) {
    const capture = this.session.app()?.appCaptures.get(id);
    return capture && this.started.get(capture);
  }

  private nativeShares() {
    return [...this.session.app()?.appCaptures ?? []].flatMap(([id, capture]) => {
      const share = this.started.get(capture);
      return share ? [[id, share] as const] : [];
    });
  }

  inputState(app: ChannelApp, id: string, state: ChannelRemoteControlState): void {
    if (this.session.app() !== app) return;
    // After a transfer the old capture can still report until its stop is acknowledged.
    if (this.nativeShare(id)?.share.browser) return;
    this.rememberControlOff(app, id, state.mode === "off");
    this.session.patch({ remoteControls: new Map(this.session.view().remoteControls).set(id, state) });
  }

  rememberControlOff(app: ChannelApp, id: string, off: boolean): void {
    const native = app === this.session.app() ? this.nativeShare(id) : undefined;
    if (native && !native.share.browser) native.share.controlOff = off;
  }

  previewFailure = (id: string): string | undefined => this.session.stages().screenStage(id)?.screens.get(id)?.previewFailure;
  clearPreviewFailure = (id: string): void => {
    const share = this.session.stages().screenStage(id)?.screens.get(id);
    if (!share?.previewFailure) return;
    delete share.previewFailure;
    this.session.changed();
  };

  /** Restores the stage row and the picture of each native share the room still publishes from its App session. */
  restorePreviews(): void {
    const app = this.session.app();
    if (this.session.view().connection !== "connected" || !app?.connected) return;
    for (const [id, native] of this.nativeShares()) {
      const publication = this.session.snapshot()?.publications.find(value => value.kind === "screen" && value.id === id && value.roomId === native.roomId);
      if (!publication || native.sessionId !== publication.sessionId) continue;
      const stage = this.session.stages().stage(native.roomId);
      if (!stage.screens.has(id)) stage.restoreScreen(native.share);
      this.session.localEndpoint(app, native.sessionId);
      if (this.session.viewing().isWatching(id) || this.session.pending(`watch:${id}`) || this.session.viewing().left(id)) continue;
      void this.session.watch(id, native.roomId, this.session.lifetime()).catch(() => {});
    }
  }

  /** A room this page can no longer read or reach ends the permits its pickers hold. */
  update(state: ChannelSnapshot): void {
    for (const [key, { roomId }] of this.externalPreviews) {
      if (!readableRoom(state.channel.rooms, roomId)?.available)
        void this.releaseExternalPreview(key).catch(() => {});
    }
  }

  viewSlice(): Pick<ChannelView, "nativeShares"> {
    return { nativeShares: this.nativeShares().map(([id, { roomId, roomName, title, returned }]) => ({ id, roomId, roomName, title, returned })) };
  }

  /** The App link closed: the pickers' permits go with it. */
  appClosed(): void {
    this.clearExternalPreviews();
  }

  /** The App reported that a capture ended or failed. */
  captureState(app: ChannelApp, id: string, error?: "capture_audio_failed" | "capture_failed"): void {
    if (this.session.app() !== app) return;
    this.session.stages().forgetInactiveScreen(id);
    this.session.patch(error ? { error } : {});
  }

  /** The App moved a native share to a new publication. */
  captureRebound(app: ChannelApp, { previousPublicationId, publicationId, sessionId, roomId }: NativeCaptureRebound): void {
    const native = this.session.app() === app ? this.nativeShare(publicationId) : undefined;
    if (native?.roomId !== roomId) return;
    this.session.stages().get(roomId)?.forgetInactiveScreen(previousPublicationId);
    this.session.viewing().retire(previousPublicationId);
    // The Browser stream can still be live at the old publication ID.
    const { browser: _browser, ...settings } = native.share;
    native.share = { ...settings, id: publicationId, qualityEdit: undefined, audioChange: undefined, microphoneChange: undefined, requestedAudioBitrate: undefined };
    native.sessionId = sessionId;
    native.returned = true;
    this.restorePreviews();
    this.session.changed();
  }

  /** The App reported an external input's state. */
  externalInputChanged(app: ChannelApp, event: NativeExternalInputState): void {
    if (this.session.app() !== app) return;
    if (event.state === "prepared" && app.externalInput(event.publicationId)?.started)
      void this.commitExternalScreen(app, event).catch(() => {});
    if (event.state === "closed") {
      for (const [key, preview] of this.externalPreviews)
        if (preview.id === event.publicationId) this.externalPreviews.delete(key);
      this.session.stages().forgetInactiveScreen(event.publicationId);
    }
    this.session.changed();
  }

  /**
   * Stops the App's captures and preparations when the session releases. Native shares keep running and only
   * lose a pending preparation.
   */
  release(): void {
    this.session.app()?.stopCaptures(new Map(this.nativeShares()));
  }

  async publish(roomId: string, stream: MediaStream, { audio, profile, codec, camera, source, publicationId, signal }: { signal?: AbortSignal; audio?: HostAudio; profile?: QualityProfile; codec?: BrowserVideoCodecPreference; camera?: boolean; source?: ScreenSource; publicationId?: string } = {}): Promise<string> {
    const id = publicationId ?? newShareId();
    return this.session.stages().stage(roomId).admitBrowser(id, this.session.stages().screenDefaults(profile), stream, { audio, camera, codec, source, signal })
      .catch(error => this.session.withdrawLost(error, roomId, id));
  }

  start = (roomId: string, target: SourceTarget, source: BrowserCaptureSource = "browser", deviceId = ""): Promise<void> => this.session.action(sourceActionKey(roomId, target), async () => {
    if (source === "camera" ? !navigator.mediaDevices?.getUserMedia : !navigator.mediaDevices?.getDisplayMedia) throw new Error("capture_unavailable");
    const stage = this.session.stages().stage(roomId);
    const selected = stage.selectScreen(target, this.session.stages().screenDefaults(), source);
    const { share, selection, settings, current } = selected;
    try {
      const candidate = await stage.acquireBrowser(selected, source, deviceId);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const { video, metadata, codec, available } = candidate;
      if (!available()) throw new Error("capture_unavailable");
      const previous = share.browser;
      stage.beginScreenCommit(selection);
      const app = this.session.app();
      if (previous || app?.hasCapture(share.id)) {
        const sessionId = this.session.view().sessionId;
        if (!sessionId) throw new Error("disconnected");
        const change = { source: metadata, videoSettings: screenVideoSettings(settings.profile, codec) };
        if (previous) await this.session.request({ type: "transfer_source", publicationId: share.id, toSessionId: sessionId }, { roomId, signal: selection.controller.signal });
        else {
          try { await app!.transferSource(share.id, sessionId); }
          catch (error) {
            // Core may have transferred ownership before the App reply was lost.
            await this.session.request({ type: "unpublish", publicationId: share.id }, { roomId }).catch(() => {});
            throw error;
          }
        }
        if (!current()) {
          this.session.send({ type: "unpublish", publicationId: share.id });
          throw new DOMException("Capture cancelled", "AbortError");
        }
        if (previous ? !available() : video.readyState !== "live") {
          if (!previous) {
            // The Native transfer already made this Browser the publication owner.
            this.session.send({ type: "unpublish", publicationId: share.id });
            await this.stop(share.id);
          }
          throw new Error("capture_unavailable");
        }
        const install = () => stage.installBrowserReplacement(selected, source, candidate, previous,
          this.session.view().state?.publications.find(publication => publication.id === share.id)?.paused ?? false);
        if (previous) {
          // The same endpoint keeps its proven paths and old input until the room accepts the new source.
          await stage.editBrowser(share, change, async publish => {
            await publish(selection.controller.signal);
            if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            if (!available()) throw new Error("capture_unavailable");
            install();
          });
        } else {
          install();
          const reporting = stage.editBrowser(share, change, publish => publish(selection.controller.signal));
          const stopping = app!.stopCapture(share.id);
          const remoteControls = new Map(this.session.view().remoteControls);
          remoteControls.delete(share.id);
          this.session.patch({ remoteControls });
          this.session.viewing().retire(share.id);
          this.session.refreshActivity();
          const effects = await Promise.allSettled([reporting, stopping]);
          for (const effect of effects) if (effect.status === "rejected") throw effect.reason;
        }
      } else {
        candidate.take();
        await this.publish(roomId, candidate.stream, { audio: candidate.audio, profile: settings.profile, codec, camera: source === "camera", source: metadata, publicationId: share.id, signal: selection.controller.signal });
        share.profile = settings.profile;
        share.codecMode = settings.codecMode;
        share.codec = codec;
        share.encodingExecution = "auto";
      }
      stage.applyScreenSelection(share, selection);
      await this.finishScreenSelection(roomId, share.id, selection);
      if (app?.externalInput(share.id)) {
        const stopping = app.stopCapture(share.id);
        this.session.viewing().retire(share.id);
        this.session.refreshActivity();
        await stopping;
      }
    } catch (error) {
      stage.failSelection(selection, error);
      throw error;
    } finally {
      stage.finishSelection(selection);
      if (!stage.screens.has(share.id)) this.session.refreshActivity();
    }
  });

  async cancelReplacement(target: SourceTarget): Promise<void> {
    const stage = (target.kind === "watch" ? this.session.stages().watchStage(target.id) : this.session.stages().screenStage(target.id))
      ?? [...this.session.stages().values()].find(room => room.selectionFor(target) || room.screenFor(target));
    if (!stage) return;
    const selection = stage.selectionFor(target);
    const screen = stage.screenFor(target);
    const work: Promise<unknown>[] = [this.releaseExternal(stage.roomId, target)];
    if (selection) {
      stage.finishSelection(selection);
      if (target.kind === "watch" && selection.screenId) {
        if (selection.committing || stage.screens.get(selection.screenId)?.browser || this.session.app()?.hasCapture(selection.screenId))
          work.push(this.retireOwned(selection.screenId));
        else if (this.session.app()) work.push(this.session.app()!.cancelCapture(selection.screenId));
      }
    }
    if (target.kind === "watch" && screen?.armedTarget?.kind === "watch" && this.session.app() && !selection?.committing)
      work.push(this.abandonArmed(screen));
    this.session.changed();
    await Promise.all(work);
  }

  /** Retires an App input armed for a target that has ended. That end stands whatever the App answers, and a closing App link can lose the answer. */
  async abandonArmed(share: ScreenShare): Promise<void> {
    delete share.armedTarget;
    await this.session.app()?.cancelExternalInput(share.id).catch(() => {});
    this.session.stages().forgetInactiveScreen(share.id);
  }

  private async finishScreenSelection(roomId: string, screenId: string, selection: SourceSelection): Promise<void> {
    selection.controller.signal.throwIfAborted();
    const watchId = selection.target.kind === "watch" ? selection.target.id : undefined;
    if (watchId) {
      const local = this.session.stages().get(roomId)?.screens.get(screenId)?.browser;
      const captureId = this.session.app()?.captureId(screenId);
      try {
        await this.session.request({ type: "stop_watch", roomId, id: watchId, successorScreenId: screenId }, { signal: selection.controller.signal });
      } catch (error) {
        if (this.session.stages().get(roomId)?.current(selection) && (local ? this.session.stages().get(roomId)?.screens.get(screenId)?.browser === local
          : captureId && this.session.app()?.captureId(screenId) === captureId)) await this.retireOwned(screenId);
        throw error;
      }
      this.session.retirePlayer(watchId, "screen-replacement");
      this.session.refreshActivity();
    }
  }

  private async previewCommittedCapture(roomId: string, id: string, current: () => boolean, selection: SourceSelection): Promise<void> {
    const share = this.session.stages().get(roomId)?.screens.get(id);
    const [retirement, preview] = await Promise.allSettled([
      this.finishScreenSelection(roomId, id, selection),
      this.session.viewing().isWatching(id) ? undefined : this.session.watch(id, roomId, selection.controller.signal),
    ]);
    if (!current()) throw new DOMException("Capture stopped", "AbortError");
    if (retirement.status === "rejected") throw retirement.reason;
    if (share && preview.status === "rejected" && !this.session.viewing().isWatching(id)) {
      const error: unknown = preview.reason;
      const code = error instanceof DOMException ? error.name : error instanceof Error ? error.message : "operation_failed";
      if (code !== "AbortError") {
        share.previewFailure = code;
        this.session.changed();
      }
    }
  }

  cameraPreviews = (signal: AbortSignal, publish: (sources: CameraPreview[]) => void): Promise<void> => {
    for (const stage of this.session.stages().values()) for (const { browser } of stage.screens.values()) {
      if (browser?.camera && browser.stream.getVideoTracks().some(track => track.readyState === "live"))
        return loadCameraPreviews(signal, publish, browser.stream);
    }
    return loadCameraPreviews(signal, publish, undefined);
  };
  nativeSources = async (signal?: AbortSignal): Promise<NativeCaptureSources> => {
    signal?.throwIfAborted();
    const app = await this.session.connectApp(signal);
    const sources = await app.sources(signal);
    if (this.session.app() !== app || !app.connected || this.session.closed()) throw new Error("app_context_changed");
    return sources;
  };
  soundCarrier = (roomId: string, target: SourceTarget, source?: NativeCaptureTarget,
    options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">): string | undefined =>
    this.session.stages().get(roomId)?.soundCarrier(target, source, options);

  // A picker owns its permit until Start takes it. Only started inputs get a stage row.
  private externalPreviews = new Map<string, { roomId: string; id: string; controller: AbortController; ready: Promise<void> }>();

  prepareExternal = (roomId: string, target: SourceTarget): Promise<void> => {
    const key = sourceActionKey(roomId, target);
    const previous = this.externalPreviews.get(key);
    if (previous) return previous.ready;
    const stage = this.session.stages().get(roomId), share = stage?.screenFor(target);
    if (share && this.session.app()?.externalInput(share.id)?.started) return Promise.resolve();
    if (stage?.selectionFor(target) || this.session.pending(key) || this.session.pending(`stop:${target.id}`))
      return Promise.reject(new Error("operation_pending"));
    if (target.kind === "screen" && !share) return Promise.reject(new Error("capture_unavailable"));
    if (target.kind === "watch" && !stage?.watch(target.id)?.owner) return Promise.reject(new Error("watch_unavailable"));
    const id = share?.id ?? (target.kind === "watch" ? newShareId() : target.id);
    const controller = new AbortController();
    const ready = this.session.connectApp(controller.signal).then(async app => {
      await app.prepareExternalInput(id, roomId, controller.signal);
      controller.signal.throwIfAborted();
      this.session.changed();
    }).catch(error => {
      if (this.externalPreviews.get(key)?.controller === controller) this.externalPreviews.delete(key);
      throw error;
    });
    this.externalPreviews.set(key, { roomId, id, controller, ready });
    return ready;
  };

  releaseExternal = (roomId: string, target: SourceTarget): Promise<void> =>
    this.releaseExternalPreview(sourceActionKey(roomId, target));

  private async releaseExternalPreview(key: string): Promise<void> {
    const preview = this.externalPreviews.get(key);
    if (!preview) return;
    this.externalPreviews.delete(key);
    preview.controller.abort();
    const releasing = this.session.app()?.releaseExternalInput(preview.id);
    this.session.changed();
    await releasing;
  }

  clearExternalPreviews(): void {
    for (const key of this.externalPreviews.keys()) void this.releaseExternalPreview(key).catch(() => {});
  }

  externalInput = (roomId: string, target: SourceTarget) => {
    const share = this.session.stages().get(roomId)?.screenFor(target);
    const publicationId = share?.id ?? this.externalPreviews.get(sourceActionKey(roomId, target))?.id;
    if (!publicationId) return;
    const input = this.session.app()?.externalInput(publicationId);
    return input && { ...input, publicationId, replacing: !!(share?.browser || share?.native) };
  };
  cancelExternal = (roomId: string, target: SourceTarget): Promise<void> => {
    if (this.session.stages().sourceSelectionCommitting(roomId, target)) return Promise.resolve();
    const share = this.session.stages().get(roomId)?.screenFor(target), app = this.session.app();
    const candidate = share && app?.externalInput(share.id);
    if (!share || !app || !candidate?.started || candidate.state === "live") return Promise.resolve();
    return this.session.action(`stop:${share.id}`, async () => {
      const armed = share.armedTarget;
      await app.cancelExternalInput(share.id);
      if (share.armedTarget === armed) delete share.armedTarget;
      this.session.stages().forgetInactiveScreen(share.id);
      this.session.changed();
    });
  };
  startExternal = (roomId: string, target: SourceTarget): Promise<void> => this.session.action(sourceActionKey(roomId, target), async () => {
    const key = sourceActionKey(roomId, target);
    const preview = this.externalPreviews.get(key);
    // Claim synchronously, before closing the picker runs its cleanup.
    this.externalPreviews.delete(key);
    const stage = this.session.stages().stage(roomId);
    let selection: SourceSelection | undefined;
    try {
      const selected = stage.selectScreen(target, this.session.stages().screenDefaults(), "obs", preview?.id);
      const { share, current } = selected;
      selection = selected.selection;
      const signal = selection.controller.signal;
      if (preview) {
        signal.addEventListener("abort", () => preview.controller.abort(), { once: true });
        await preview.ready;
      }
      const app = preview ? this.session.app() : await this.session.connectApp(signal);
      if (!current() || !app) throw new DOMException("Input cancelled", "AbortError");
      if (!preview && !app.externalInput(share.id)) await app.prepareExternalInput(share.id, roomId, signal);
      if (!current()) throw new DOMException("Input cancelled", "AbortError");
      const prepared = app.startExternalInput(share.id);
      share.armedTarget = target;
      stage.completeSelection(selection, "armed");
      this.session.changed();
      // Commit waits for this source action to finish, just like a later WHIP event.
      if (prepared) void this.commitExternalScreen(app, prepared).catch(() => {});
    } catch (error) {
      if (selection) stage.failSelection(selection, error);
      preview?.controller.abort();
      const id = preview?.id ?? selection?.screenId;
      if (id && this.session.app()?.externalInput(id)?.started === false) await this.session.app()!.releaseExternalInput(id).catch(() => {});
      throw error;
    } finally { if (selection) stage.finishSelection(selection); }
  });
  private async commitExternalScreen(app: ChannelApp, event: Extract<NativeExternalInputState, { state: "prepared" | "live" }>): Promise<void> {
    const stage = this.session.stages().screenStage(event.publicationId);
    const share = stage?.screens.get(event.publicationId);
    if (!stage || !share?.armedTarget) return;
    const { roomId } = stage;
    const armed = share.armedTarget;
    const target: SourceTarget = armed.kind === "watch" ? armed : { kind: "screen", id: share.id };
    const input = app.externalInput(share.id);
    // A prepared input is announced once. A disconnected writer still owns its binding,
    // but cannot accept a publication until it resumes.
    const room = () => readableRoom(this.session.snapshot()?.channel.rooms, roomId);
    const binding = room()?.delivery?.bindingId;
    if (!binding) return;
    const prepared = () => this.session.app() === app && stage.screens.get(share.id) === share
      && share.armedTarget === armed && app.externalInput(share.id) === input && input?.state === "prepared" && input.captureId === event.captureId
      && room()?.delivery?.bindingId === binding;
    const busy = () => this.session.view().connection !== "connected" || !room()?.available
      || stage.selectionFor(target) || this.session.pending(sourceActionKey(roomId, target)) || this.session.pending(`stop:${share.id}`)
      || (share.browser && share.qualityEdit?.current());
    while (prepared() && busy()) {
      const retained = await new Promise<boolean>(resolve => {
        const unsubscribe = this.session.subscribe(() => {
          const valid = prepared();
          if (valid && busy()) return;
          unsubscribe();
          resolve(valid);
        });
      });
      if (!retained) return;
    }
    if (!prepared()) return;
    const committing = this.session.action(sourceActionKey(roomId, target), async () => {
      const selection = stage.selectSource(target, undefined, "obs");
      stage.beginScreenCommit(selection, share.id);
      const current = () => this.session.app() === app && stage.screens.get(share.id) === share
        && stage.current(selection) && room()?.delivery?.bindingId === binding
        && app.externalInput(share.id)?.captureId === event.captureId;
      try {
        let codec;
        try {
          codec = captureCodec(event.codec);
          const browser = share.browser;
          if (browser) {
            await this.session.request({ type: "transfer_source", publicationId: share.id, toSessionId: event.sessionId }, { roomId });
            // The room has handed this publication to the App, even if OBS
            // restarted while the reply was in flight. Never transfer it twice.
            stage.detachBrowser(share.id, browser);
          }
          if (!current()) throw new DOMException("Input cancelled", "AbortError");
          await app.commitCapture(share.id, event.captureId);
        } catch (error) {
          if (!current()) throw new DOMException("Input cancelled", "AbortError");
          await app.cancelCapture(share.id).catch(() => {});
          throw error;
        }
        if (!current()) return;
        stage.commitExternalScreen(share, selection, codec);
        const remoteControls = new Map(this.session.view().remoteControls);
        remoteControls.delete(share.id);
        this.session.patch({ remoteControls });
        await this.previewCommittedCapture(roomId, share.id, current, selection);
      } catch (error) {
        stage.failSelection(selection, error);
        throw error;
      } finally { stage.finishSelection(selection); }
    });
    // OBS starts this from outside the page, so no surface here waits for it.
    this.session.background(sourceActionKey(roomId, target), committing);
    return committing;
  }
  nativePreview = (target: NativeCaptureTarget, signal?: AbortSignal): Promise<string | null> =>
    this.session.app()?.preview(target, signal) ?? Promise.resolve(null);
  nativeCaptureRequest = (roomId: string, target: SourceTarget) => {
    const share = this.session.stages().get(roomId)?.screenFor(target);
    return share && this.session.app()?.captureRequest(share.id);
  };
  nativeCaptureSelection = (roomId: string, target: SourceTarget) => {
    const share = this.session.stages().get(roomId)?.screenFor(target);
    return share?.native && { ...share.native, current: !share.browser && !!this.session.app()?.screens.has(share.id) };
  };

  sourceMicrophone = (publicationId: string) => this.session.stages().screenStage(publicationId)?.sourceMicrophone(publicationId);
  sourceMicrophones = (publicationId: string, signal?: AbortSignal) => this.session.stages().screenStage(publicationId)?.screens.get(publicationId)?.browser
    ? browserCaptureDevices("audioinput") : this.session.app()?.hasSourceAudioControl(publicationId) ? this.session.app()!.sourceMicrophones(signal) : Promise.resolve([]);

  setSourceMicrophone = (publicationId: string, settings: SourceMicrophoneSettings): Promise<void> =>
    this.session.stages().screenStage(publicationId)?.setSourceMicrophone(publicationId, settings) ?? Promise.reject(new Error("microphone_unavailable"));

  encodingExecution = (publicationId: string) => this.session.stages().screenStage(publicationId)?.screens.get(publicationId)?.encodingExecution;
  encodingExecutionEditable = (id: string): boolean => this.session.stages().screenStage(id)?.screenEncodingExecutionEditable(id) ?? false;
  setEncodingExecution = (id: string, execution: EncodingExecution): Promise<void> => this.session.action(`codec:${id}`, () =>
    this.session.stages().screenStage(id)?.setScreenEncodingExecution(id, execution, this.session.lifetime()) ?? Promise.reject(new Error("capture_unavailable")));

  codec = (publicationId: string) => {
    const share = this.session.stages().screenStage(publicationId)?.screens.get(publicationId);
    return share && { mode: share.codecMode, primary: share.codec?.primary,
      formats: share.browser ? [...floorVideoCodecs("h264"), ...sendableBetterVideoCodecs()]
        : share.native ? this.session.app()?.captureFormats ?? [] : floorVideoCodecs("h264"),
      editable: this.encodingExecutionEditable(publicationId)
      || !!share.browser?.admitted && typeof RTCRtpSender !== "undefined" && typeof RTCRtpSender.getCapabilities === "function"
        && typeof RTCRtpSender.prototype?.setParameters === "function" };
  };

  quality = (publicationId: string) => this.session.stages().screenStage(publicationId)?.screenQuality(publicationId);
  setCodec = (id: string, mode: BrowserVideoCodecMode): Promise<void> => this.session.action(`codec:${id}`, () =>
    this.session.stages().screenStage(id)?.setScreenCodec(id, mode, this.session.lifetime()) ?? Promise.reject(new Error("capture_unavailable")));

  setQuality = (publicationId: string, profile: QualityProfile): Promise<void> =>
    this.session.pending(`codec:${publicationId}`) ? Promise.reject(new Error("operation_pending")) :
    this.session.stages().screenStage(publicationId)?.setScreenQuality(publicationId, profile) ?? Promise.reject(new Error("capture_unavailable"));

  sourceAudio = (publicationId: string) => this.session.stages().screenStage(publicationId)?.sourceAudio(publicationId);
  setSourceAudio = (publicationId: string, settings: { bitrate?: number; level?: number; muted?: boolean }): Promise<void> =>
    this.session.stages().screenStage(publicationId)?.setSourceAudio(publicationId, settings) ?? Promise.reject(new Error("capture_unavailable"));
  startNative = (roomId: string, sourceTarget: SourceTarget, { target, audio, excludeAudio, showCaptureBorder, showCursor, renderEndpointId }: NativeCaptureSelection): Promise<void> => this.session.action(sourceActionKey(roomId, sourceTarget), async () => {
    const stage = this.session.stages().stage(roomId);
    const selected = stage.selectScreen(sourceTarget, this.session.stages().screenDefaults(), "native");
    const { share, selection, settings, current } = selected;
    const signal = selection.controller.signal;
    const native = { target, audio, renderEndpointId, excludeAudio: target.kind === "display" ? excludeAudio : undefined, showCaptureBorder, showCursor };
    let app: ChannelApp | undefined;
    let ownsPreparation = false;
    try {
      stage.reserveNativeSound(selection, native);
      app = await this.session.connectApp(signal);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const mode = settings.codecMode;
      app.requireCaptureCodec(mode, settings.encodingExecution);
      const codecMode = !app.supportsStrictEncoding && !settings.codec && mode === "auto"
        && app.captureFormats?.includes("vp8") && !supportsH264Receive() ? "vp8" : mode;
      const preparing = app.prepareCapture(share.id, roomId, {
        ...native, excludeAudio: audio ? native.excludeAudio : undefined, renderEndpointId: audio ? renderEndpointId : undefined,
        profile: settings.profile, codecMode, encodingExecution: settings.encodingExecution, gain: share.volume.muted ? 0 : share.volume.level,
      }, signal);
      this.session.changed();
      const prepared = await preparing;
      ownsPreparation = true;
      if (!current() || this.session.app() !== app) throw new DOMException("Capture cancelled", "AbortError");
      const codec = appliedCaptureCodec(prepared.codec, mode);
      stage.beginScreenCommit(selection);
      if (share.browser) await this.session.request({ type: "transfer_source", publicationId: share.id, toSessionId: prepared.sessionId }, { roomId });
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const replacesCapture = app.captureId(share.id) !== undefined;
      // A direct Native replacement already has its previous source's applied policy.
      const direct = !share.browser && this.nativeShare(share.id)?.share === share;
      const capture = await app.commitCapture(share.id, prepared.captureId, !direct && share.controlOff);
      ownsPreparation = false;
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      this.started.set(capture, { roomId, roomName: this.session.view().state?.channel.rooms.find(room => room.id === roomId)?.name ?? roomId,
        title: target.title, sessionId: prepared.sessionId, share });
      stage.commitNativeScreen(selected, native, codec);
      const remoteControls = new Map(this.session.view().remoteControls);
      if (replacesCapture) remoteControls.delete(share.id);
      else {
        const initial = remoteControls.get(share.id);
        if (initial) share.controlOff = initial.mode === "off";
      }
      this.session.patch({ remoteControls });
      await this.previewCommittedCapture(roomId, share.id, () => current() && this.session.app() === app, selection);
    } catch (error) {
      stage.failSelection(selection, error);
      if (ownsPreparation) await app?.cancelCapture(share.id).catch(() => {});
      throw error;
    } finally { stage.finishSelection(selection); }
  });
  setDirectLimit = (publicationId: string, limit: number | null): Promise<void> => this.screenOwnerCommand(publicationId, "direct-limit:" + publicationId, () => {
    if (limit !== null && (!Number.isInteger(limit) || limit < 0 || limit > U32_MAX)) throw new Error("invalid_relay_capacity");
    return { type: "set_screen_direct_limit", publicationId, limit };
  }, app => app.setCaptureDirectLimit(publicationId, limit));
  setTitle = (publicationId: string, title: string | null): Promise<void> => this.screenOwnerCommand(publicationId, `title:${publicationId}`,
    () => ({ type: "set_title", publicationId, title: title?.trim() || null }), (app, command) => app.setCaptureTitle(publicationId, command.title));
  /**
   * Sends a screen setting to whoever runs the capture: the room for this page's Browser capture, the App for its own.
   * The command is built after the publication and connection checks, so their errors come first.
   */
  private async screenOwnerCommand<C extends ChannelCommand>(publicationId: string, key: string, command: () => C,
    native: (app: ChannelApp, command: C) => Promise<void>): Promise<void> {
    const publication = this.session.view().state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    if (!publication) throw new Error("publication_unavailable");
    if (this.session.view().connection !== "connected") throw new Error("disconnected");
    const built = command();
    if (this.session.stages().get(publication.roomId)?.screens.get(publicationId)?.browser && publication.sessionId === this.session.view().sessionId) {
      await this.session.action(key, () => this.session.request(built, { roomId: publication.roomId }));
    } else if (this.session.app()?.screens.has(publicationId)) {
      await this.session.action(key, () => native(this.session.app()!, built));
    } else throw new Error("not_publication_owner");
  }
  setPaused = async (publicationId: string, paused: boolean): Promise<void> => {
    const publication = this.session.view().state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    if (!publication) throw new Error("publication_unavailable");
    const stage = this.session.stages().get(publication.roomId), share = stage?.screens.get(publicationId);
    if (stage && share?.browser && publication.sessionId === this.session.view().sessionId) {
      stage.setBrowserPaused(share, paused);
      this.session.refreshActivity();
      if (this.session.view().connection !== "connected") return;
      const command = { type: "set_paused" as const, publicationId, paused };
      if (this.session.pending(`pause:${publicationId}`)) { this.session.send(command); return; }
      await this.session.action(`pause:${publicationId}`, async () => {
        try { await this.session.request(command, { roomId: publication.roomId }); }
        catch (error) { if (!(error instanceof Error) || error.message !== "disconnected") throw error; }
      });
    } else if (this.session.app()?.screens.has(publicationId)) {
      if (this.session.view().connection !== "connected") throw new Error("disconnected");
      await this.session.action(`pause:${publicationId}`, () => this.session.app()!.setCapturePaused(publicationId, paused));
    } else throw new Error("not_publication_owner");
  };
  stop = (publicationId: string): Promise<void> => {
    const id = this.session.stages().screenToStop(publicationId);
    return this.session.action(`stop:${id}`, async () => {
      await Promise.all([this.cancelReplacement({ kind: "screen", id }), this.retireOwned(id)]);
    });
  };

  async retireOwned(publicationId: string, successorWatchId?: string): Promise<void> {
    const stage = this.session.stages().screenStage(publicationId), local = stage?.screens.get(publicationId)?.browser;
    const app = this.session.app();
    const native = this.nativeShare(publicationId);
    if (successorWatchId) {
      if (stage && local) {
        await this.session.request({ type: "unpublish", publicationId, successorWatchId }, { roomId: stage.roomId });
        // The room's snapshot without this screen can come before the reply and has then detached it already.
        stage.detachBrowser(publicationId, local);
        // The room already gave this publication to its successor, which a cancel lost with the App link must not undo.
        await this.session.app()?.cancelExternalInput(publicationId).catch(() => {});
      } else if (app && !app.hasCapture(publicationId) && app.externalInput(publicationId)) {
        // An input still waiting for OBS has published nothing, so the same holds for its cancel.
        await app.cancelExternalInput(publicationId).catch(() => {});
      } else {
        if (!app) throw new Error("capture_unavailable");
        await app.stopCapture(publicationId, successorWatchId);
      }
    }
    if (successorWatchId) {
      stage?.screenRemoved(publicationId);
      this.session.viewing().retire(publicationId);
      this.session.refreshActivity();
      return;
    }

    const stopping = app?.stopCapture(publicationId);
    const withdrawing = stage && local && this.retirePublication(publicationId, local, stage.roomId);
    if (stage && local && !native) {
      stage.screenRemoved(publicationId);
      await Promise.all([stopping, withdrawing]);
      return;
    }

    const [stopped] = await Promise.all([stopping, withdrawing]);
    if (!stopped || this.session.app() !== app || app?.captureId(stopped) || this.session.stages().screenStage(stopped)?.screens.get(stopped)?.browser) return;

    this.session.stages().screenStage(stopped)?.screenRemoved(stopped);
    this.session.viewing().retire(stopped);
    this.session.refreshActivity();
  }

  async retirePublication(publicationId: string, expected: BrowserPublication, roomId: string): Promise<void> {
    const stage = this.session.stages().get(roomId);
    const submitted = stage?.browserSubmitted(publicationId);
    if (!stage?.detachBrowser(publicationId, expected)) return;
    this.session.viewing().retire(publicationId);
    stage.forgetInactiveScreen(publicationId);
    this.session.refreshActivity();
    if (submitted && this.session.view().connection === "connected")
      await this.session.request({ type: "unpublish", publicationId }, { roomId });
  }
}
