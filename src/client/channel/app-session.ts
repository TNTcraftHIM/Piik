import { readRoomPreferences } from "../lib/room-preferences";
import type { TunnelAddress, TunnelAddressAction, TemporaryAddressAction } from "../native/temporary-address";
import type { RemoteControlMode } from "../remote-control/protocol";
import { ChannelApp, discoverChannelAppHealth, readAppDefaultProfile, type ChannelStopShortcut, type NativeConnectionMetrics } from "./app-link";
import type { ForwardingPlan } from "./forwarding-plan";
import type { ChannelMedia } from "./media";
import { can, type ChannelCommand, type ChannelSnapshot } from "./protocol";
import type { RoomStages } from "./room-stages";
import type { ScreenSharing } from "./screen-sharing";
import type { ChannelView } from "./types";

/** What the App link uses from the session, which keeps the connection, the identity, the forwarding plan, the screens, the stages, voice, the media engine and the view. */
export interface AppSessionPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  /** The connection now carrying the session: a helper report holds only for the connection that sent it. */
  socket(): WebSocket | null;
  credential(): string | undefined;
  closed(): boolean;
  /** The session's one entry for linking the App, which activation goes through like every other owner. */
  connectApp(signal: AbortSignal | undefined, verifiedHealth?: unknown): Promise<ChannelApp>;
  forwarding(): Pick<ForwardingPlan, "apply" | "rememberApp" | "endpointsChanged">;
  screens(): Pick<ScreenSharing, "appClosed" | "captureState" | "captureRebound" | "externalInputChanged">;
  stages(): Pick<RoomStages, "values">;
  /** Whether this page is in a voice room. */
  voiceJoined(): boolean;
  media(): Pick<ChannelMedia, "refreshScreenBufferTarget">;
  action<T>(key: string, work: () => Promise<T>, reportError?: boolean): Promise<T>;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  /** Settles once ready() holds, and fails when the signal aborts, the session closes or the wait runs out. */
  until(ready: () => boolean, signal: AbortSignal | undefined): Promise<void>;
  request(command: ChannelCommand, signal?: AbortSignal): Promise<void>;
  /** A check that throws once the connection, session, identity or domain it started with changes. */
  context(): () => void;
  /** The room and screen as they are now, and a check that throws once either changes. */
  connectionContext(roomId: string, publicationId?: string): { bindingId: string; current(): void };
  patch(patch: Partial<Pick<ChannelView, "remoteControls">>): void;
  /** The App's state changed, so the view must show it. */
  changed(): void;
}

/**
 * This page's link to the App on its machine. It owns the linked App, the helper endpoint this page last reported,
 * the App endpoints it learned are on this machine and the reading or adoption of the App's default profile. The
 * App closing ends the link, and an identity change or the session's close releases it; the session's release
 * forgets the endpoints.
 */
export class AppSession {
  /** The linked App, from its first link until it closes or is released. */
  current: ChannelApp | undefined;
  private appHelper?: { socket: WebSocket | null; sessionId: string; helperSessionId: string | null };
  private localNativeEndpoints = new Set<string>();
  private canAdoptAppDefault = false;
  private appDefaultAdoption: AbortController | null = null;

  constructor(private readonly session: AppSessionPort) {}

  private scopedNativePreparation(state: ChannelView["state"] | undefined) {
    return this.current?.nativePreparation?.filter(attempt => state?.channel.rooms.some(room =>
      room.id === attempt.roomId && can(room, "read") && room.available && room.delivery?.bindingId === attempt.bindingId)
      && state?.publications.some(publication => publication.roomId === attempt.roomId && publication.id === attempt.publicationId));
  }

  /** The view derives the preparation from the App; an update that leaves it empty, as it was, notifies nobody. */
  private publishNativePreparation(): void {
    const nativePreparation = this.scopedNativePreparation(this.session.view().state);
    if (!nativePreparation?.length && !this.session.view().nativePreparation?.length) return;
    this.session.changed();
  }

  /** The link's part of the view, with the preparation scoped to this state. */
  viewSlice(state: ChannelView["state"] | undefined): Pick<ChannelView, "nativePreparation" | "pagePlayer" | "appConnected" | "appControlConnected"
    | "appPort" | "diagnosticAppPort" | "canManageSiteAddress" | "temporaryAddress" | "tunnelAddress" | "backgroundVoiceShortcuts"
    | "externalScreenInputAvailable" | "captureSystemPicker"> {
    return {
      nativePreparation: this.scopedNativePreparation(state),
      pagePlayer: this.current?.pagePlayer ?? false, appConnected: !!this.current?.admittedEndpoint, appControlConnected: this.current?.connected ?? false,
      appPort: this.current?.connected ? this.current.port : undefined,
      diagnosticAppPort: this.current?.port,
      canManageSiteAddress: this.current?.connected === true && this.current.canManageSiteAddress,
      temporaryAddress: this.current?.temporaryAddress,
      tunnelAddress: this.current?.tunnelAddress,
      backgroundVoiceShortcuts: this.current?.connected ? this.current.backgroundVoiceShortcuts : undefined,
      externalScreenInputAvailable: this.current?.connected === true && this.current.externalScreenInputAvailable,
      captureSystemPicker: this.current?.connected === true && this.current.captureSystemPicker,
    };
  }

  /** The link's part of the media diagnostics. */
  diagnosticState() {
    return { appControlReady: this.current?.connected ?? false, nativeSessionIds: [...this.localNativeEndpoints],
      nativePublicationIds: [...(this.current?.screens ?? [])] };
  }

  /** A join that names no identity, name or avatar lets the first App link adopt the App's default profile. */
  joining(withoutProfile: boolean): void {
    this.canAdoptAppDefault = withoutProfile;
  }

  /** The App's default profile for the first join of a page the App opened, read while the room runtime loads. */
  async joinProfile(port: number) {
    const lookup = this.appDefaultAdoption = new AbortController();
    try {
      const health = await discoverChannelAppHealth({ port, waitForPermission: false, signal: lookup.signal });
      if (health && !lookup.signal.aborted) return await readAppDefaultProfile(health, lookup.signal);
    } catch { /* App default profile is optional on first entry. */ }
    finally {
      if (this.appDefaultAdoption === lookup) this.appDefaultAdoption = null;
    }
    return null;
  }

  /**
   * Follows an authority snapshot: an endpoint it no longer lists is no longer this machine's. Says whether this
   * page's helper must be reported again, because the reported helper changed or the App's endpoint came online.
   */
  update(state: ChannelSnapshot, previous: ChannelSnapshot | undefined, restoring: boolean): boolean {
    for (const id of this.localNativeEndpoints) if (!state.sessions.some(endpoint => endpoint.id === id)) {
      this.localNativeEndpoints.delete(id);
      this.session.forwarding().endpointsChanged();
    }
    const sessionId = this.session.view().sessionId;
    const own = state.sessions.find(session => session.id === sessionId);
    const helper = this.current?.admittedEndpoint;
    return !restoring && (own?.helperSessionId !== previous?.sessions.find(endpoint => endpoint.id === sessionId)?.helperSessionId
      || !!helper && state.sessions.some(endpoint => endpoint.id === helper && endpoint.online)
        && !previous?.sessions.some(endpoint => endpoint.id === helper && endpoint.online));
  }

  /** Ends the link: the App stops this page's captures and closes. */
  release(): void {
    this.session.screens().appClosed();
    this.retireDefaultAdoption(false);
    this.appHelper = undefined;
    const app = this.current;
    this.current = undefined;
    app?.stopCaptures();
    app?.close();
  }

  /** Links the App on this machine once and returns it when it is ready. */
  async connect(signal: AbortSignal | undefined, verifiedHealth?: unknown): Promise<ChannelApp> {
    signal?.throwIfAborted();
    const state = this.session.view().state, self = this.session.view().self;
    if (!state || !self || !this.session.credential() || this.session.closed()) throw new Error("disconnected");
    if (!this.current) {
      if (this.session.view().connection !== "connected") throw new Error("disconnected");
      // The approval operation already proved this App. A passive permission query
      // can still say "prompt" after a successful request, so do not repeat discovery.
      const health = verifiedHealth ?? await discoverChannelAppHealth({ waitForPermission: false, signal });
      signal?.throwIfAborted();
      if (this.session.closed() || this.session.view().connection !== "connected" || this.session.view().self?.id !== self.id
          || this.session.view().state?.channel.id !== state.channel.id) throw new Error("disconnected");
      if (!this.current) {
        if (!health) throw new Error("app_disconnected");
        const app: ChannelApp = new ChannelApp(health, state.channel.id, self.id, this.session.credential()!, self.name, {
          onClose: () => {
            if (this.current !== app) return;
            this.current = undefined;
            this.session.screens().appClosed();
            for (const stage of this.session.stages().values()) {
              for (const id of stage.screens.keys()) stage.forgetInactiveScreen(id);
            }
            this.session.patch({ remoteControls: new Map() });
            this.syncHelper();
          },
          onEndpointChanged: () => {
            if (this.current !== app || this.session.closed()) return;
            this.appHelper = undefined;
            this.session.changed();
            this.syncHelper();
          },
          onPublicAddressChanged: () => {
            if (this.current === app) this.session.changed();
          },
          onCaptureState: (id, error) => this.session.screens().captureState(app, id, error),
          onCaptureRebound: event => this.session.screens().captureRebound(app, event),
          onInputState: (id, state) => {
            if (this.current === app) this.session.patch({ remoteControls: new Map(this.session.view().remoteControls).set(id, state) });
          },
          onCaptureControlsChanged: () => {
            if (this.current === app) this.session.changed();
          },
          onExternalInput: event => this.session.screens().externalInputChanged(app, event),
          canReceiveVoiceShortcut: () => this.current === app && this.session.view().connection === "connected" && this.session.voiceJoined(),
          onPreparationChanged: () => {
            if (this.current === app) this.publishNativePreparation();
          },
          onRelayCapacity: capacity => {
            if (this.current === app) this.session.forwarding().rememberApp(capacity);
          },
        });
        this.current = app;
        this.session.changed();
        if (this.canAdoptAppDefault && typeof (health as { port?: unknown; token?: unknown }).port === "number"
          && typeof (health as { port?: unknown; token?: unknown }).token === "string") {
          this.canAdoptAppDefault = false;
          void this.adoptAppDefaultProfile(health as { port: number; token: string }, state.channel.id, self.id);
        }
        void app.ready.then(() => {
          if (this.current !== app || this.session.closed()) return;
          this.session.changed();
          this.syncHelper();
        }, () => {});
      }
    }
    const app = this.current;
    await app.waitReady(signal);
    if (this.current !== app || this.session.closed()) throw new DOMException("App connection cancelled", "AbortError");
    return app;
  }

  temporaryAddressAction = async (action: TemporaryAddressAction): Promise<void> => {
    const app = this.current;
    if (!app) throw new Error("app_disconnected");
    await app.temporaryAddressAction(action);
  };

  tunnelAddressAction = async (tunnel: TunnelAddress, action: TunnelAddressAction, tunnelJoinKey?: string): Promise<void> => {
    const app = this.current;
    if (!app) throw new Error("app_disconnected");
    await app.tunnelAddressAction(tunnel, action, tunnelJoinKey);
  };

  activate = async (verifiedHealth?: unknown, signal?: AbortSignal): Promise<void> => {
    const { sessionId, self, state, connection } = this.session.view();
    if (!this.session.closed() && verifiedHealth !== undefined && connection === "reconnecting" && sessionId && self && state) {
      const retired = () => this.session.closed() || this.session.view().sessionId !== sessionId || this.session.view().self?.id !== self.id
        || this.session.view().state?.channel.id !== state.channel.id;
      await this.session.until(() => retired() || this.session.view().connection === "connected", signal);
      if (retired()) throw new DOMException("Site session replaced", "AbortError");
    }
    if (this.session.closed() || this.session.view().connection !== "connected") throw new Error("disconnected");
    return this.session.action("app", async () => { await this.session.connectApp(signal, verifiedHealth); }, false);
  };

  /** Whether the App reported this endpoint as its own on this machine. */
  isLocalEndpoint(sessionId: string): boolean {
    return this.localNativeEndpoints.has(sessionId);
  }

  rememberEndpoint(app: ChannelApp, sessionId: string): void {
    if (this.current !== app || !app.connected || this.session.closed() || this.localNativeEndpoints.has(sessionId)
      || !this.session.view().state?.sessions.some(endpoint => endpoint.id === sessionId)) return;
    // This is a source-location fact, not a capture grant. Another page's
    // capture can outlive our App control socket; only endpoint retirement clears it.
    this.localNativeEndpoints.add(sessionId);
    this.session.forwarding().endpointsChanged();
    queueMicrotask(() => {
      const { sessionId: ownSessionId, self } = this.session.view(), state = this.session.snapshot();
      if (ownSessionId && self && state && this.localNativeEndpoints.has(sessionId)) this.session.forwarding().apply(ownSessionId, state, self.id);
    });
    this.session.changed();
    this.session.media().refreshScreenBufferTarget();
  }

  /** The admitted session ended, and the endpoints it learned with it. */
  forgetEndpoints(): void {
    this.localNativeEndpoints.clear();
  }

  /** Reports the App's endpoint as this page's helper, once the room lists it online. */
  syncHelper(): void {
    const { sessionId, connection } = this.session.view();
    if (this.session.closed() || connection !== "connected" || !sessionId) return;
    const app = this.current, socket = this.session.socket();
    const helperSessionId = app?.admittedEndpoint ?? null;
    const sessions = this.session.snapshot()?.sessions;
    if (helperSessionId && !sessions?.some(endpoint => endpoint.id === helperSessionId && endpoint.online)) return;
    if (app && helperSessionId) this.rememberEndpoint(app, helperSessionId);
    const reported = sessions?.find(endpoint => endpoint.id === sessionId)?.helperSessionId ?? null;
    const pending = this.appHelper;
    if (pending && pending.socket === socket && pending.sessionId === sessionId) {
      if (pending.helperSessionId === helperSessionId) return;
    } else if (reported === helperSessionId) return;
    const operation = { socket, sessionId, helperSessionId };
    this.appHelper = operation;
    void this.session.request({ type: "set_helper", helperSessionId }).catch(() => {}).finally(() => {
      if (this.appHelper === operation) this.appHelper = undefined;
    });
  }

  inputPolicy = (publicationId: string, mode: RemoteControlMode, password?: string): Promise<void> =>
    this.session.action(`input:${publicationId}`, async () => {
      if (!this.current?.screens.has(publicationId)) throw new Error("capture_unavailable");
      await this.current.inputPolicy(publicationId, { mode, password });
    }, false);

  inputDecide = (publicationId: string, requestId: string, allow: boolean): Promise<void> =>
    this.session.action(`input:${publicationId}:${requestId}`, async () => {
      const request = this.session.view().remoteControls.get(publicationId)?.requests.find(request => request.id === requestId);
      if (!this.current?.screens.has(publicationId) || !request) throw new Error("input_unavailable");
      await this.current.inputDecide(publicationId, request.peerId, request.id, allow);
    }, false);

  inputSimultaneous = (publicationId: string, enabled: boolean): Promise<void> =>
    this.session.action(`input:${publicationId}`, async () => {
      const state = this.session.view().remoteControls.get(publicationId);
      if (!this.current?.screens.has(publicationId) || !state) throw new Error("input_unavailable");
      await this.current.inputPolicy(publicationId, { mode: state.mode, simultaneous: enabled });
    }, false);

  inputShortcut = async (publicationId: string, key?: number): Promise<ChannelStopShortcut> => {
    const app = this.current, state = this.session.view().remoteControls.get(publicationId);
    if (!app?.screens.has(publicationId) || !state) throw new Error("input_unavailable");
    if (key === undefined) return { key: state.stopShortcut ?? readRoomPreferences("remoteStopKey"), available: state.stopShortcut != null,
      ...(state.stopShortcutLabel !== undefined ? { stopShortcutLabel: state.stopShortcutLabel } : {}) };
    const shortcut = await app.inputShortcut(publicationId, key);
    const current = this.session.view().remoteControls.get(publicationId);
    if (this.current === app && app.screens.has(publicationId) && current && shortcut.available) {
      this.session.patch({ remoteControls: new Map(this.session.view().remoteControls).set(publicationId, { ...current, stopShortcut: shortcut.key,
        ...(shortcut.stopShortcutLabel !== undefined ? { stopShortcutLabel: shortcut.stopShortcutLabel } : {}) }) });
    }
    return shortcut;
  };

  /** Ends a running default-profile read and, unless told otherwise, the chance to adopt one on the first link. */
  retireDefaultAdoption(clearEligibility = true): void {
    if (clearEligibility) this.canAdoptAppDefault = false;
    this.appDefaultAdoption?.abort();
    this.appDefaultAdoption = null;
  }

  private async adoptAppDefaultProfile(health: { port: number; token: string }, channelId: string, userId: string): Promise<void> {
    this.retireDefaultAdoption();
    const adoption = this.appDefaultAdoption = new AbortController();
    try {
      const defaults = await readAppDefaultProfile(health, adoption.signal);
      if (adoption.signal.aborted || this.appDefaultAdoption !== adoption) return;
      if (!defaults || (!defaults.name && !defaults.avatar)) return;
      if (this.session.closed() || this.session.view().connection !== "connected"
        || this.session.pending("profile")
        || this.session.view().state?.channel.id !== channelId
        || this.session.view().self?.id !== userId
        || this.session.view().self!.name !== "" || this.session.view().self!.avatar !== null) return;
      await this.session.request({
        type: "set_profile",
        ...(defaults.name ? { name: defaults.name } : {}),
        ...(defaults.avatar ? { avatar: defaults.avatar } : {}),
      }, adoption.signal);
    } catch { /* First-entry default application never interrupts an active channel. */ }
    finally {
      if (this.appDefaultAdoption === adoption) this.appDefaultAdoption = null;
    }
  }

  metrics = async (roomId: string, publicationId?: string, signal?: AbortSignal): Promise<NativeConnectionMetrics> => {
    signal?.throwIfAborted();
    const current = this.session.context(), app = this.current;
    if (!app?.connected) throw new Error("app_disconnected");
    const context = this.session.connectionContext(roomId, publicationId);
    const metrics = await app.connectionMetrics(roomId, publicationId, signal);
    current(); signal?.throwIfAborted();
    if (this.current !== app || !app.connected) throw new Error("room_context_changed");
    context.current();
    if (metrics.bindingId !== context.bindingId) throw new Error("invalid_response");
    return metrics;
  };
}
