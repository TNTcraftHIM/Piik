import { currentSiteResponds } from "../channel/site-health";
import { debugEvent } from "./debug";
import { diagnoseChannelFact, type ChannelHelpTopic } from "../ui/diagnosis";

export type SelfCheckChannelConnection =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed"
  | "not_applicable";

export type SelfCheckAppState = "launcher" | "connected" | "pending" | "not_connected";
export type SelfCheckAppProbeOutcome = "reachable" | "incompatible" | "unavailable";

export type IceConfigSource = "channel" | "unavailable";
export type IceConfigMode = "none" | "local-only" | "stun" | "turn" | "stun-and-turn";

export interface IceConfigSummary {
  source: IceConfigSource;
  mode: IceConfigMode;
}

export interface PageCapabilitiesSnapshot {
  secureContext: boolean;
  webAssembly: boolean;
  webrtc: boolean;
  online: boolean;
}

export interface PassiveSelfCheckSnapshot {
  page: PageCapabilitiesSnapshot;
  channel: {
    connection: SelfCheckChannelConnection;
    guideTopic: ChannelHelpTopic | null;
  };
  app: {
    state: SelfCheckAppState;
  };
  iceConfig: IceConfigSummary;
}

export type SiteCheckStatus =
  | "reused-connected"
  | "not-applicable"
  | "responded"
  | "unreachable";

export type AppCheckStatus =
  | "reused-launcher"
  | "reused-connected"
  | "reused-pending"
  | "not-connected"
  | "reachable"
  | "incompatible"
  | "unavailable";

/**
 * Browser-side ICE candidate gathering only.
 * Gathering candidates is distinct from peer candidate-pair connectivity and media playback.
 */
export type IceGatheringOutcome =
  | "external-candidates"
  | "host-only-with-ice"
  | "local-candidates-only"
  | "no-candidates"
  | "gathering-incomplete"
  | "gathering-start-failed"
  | "webrtc-unavailable";

export interface IceObservedCandidates {
  host: boolean;
  srflx: boolean;
  prflx: boolean;
  relay: boolean;
  udp: boolean;
  tcp: boolean;
}

export interface IceGatheringCheckResult {
  stage: "browser-ice-gathering";
  configSource: IceConfigSource;
  configMode: IceConfigMode;
  outcome: IceGatheringOutcome;
  observed: IceObservedCandidates;
  gatheringComplete: boolean;
  guideTopic: ChannelHelpTopic | null;
}

export interface SelfCheckResult {
  page: PageCapabilitiesSnapshot;
  channel: {
    connection: SelfCheckChannelConnection;
    siteStatus: SiteCheckStatus;
    guideTopic: ChannelHelpTopic | null;
  };
  app: {
    status: AppCheckStatus;
    guideTopic: ChannelHelpTopic | null;
  };
  iceGathering: IceGatheringCheckResult;
  suggestedTopics: readonly ChannelHelpTopic[];
}

export interface SelfCheckContext {
  channelConnection?: SelfCheckChannelConnection;
  channelError?: string | null;
  launcher?: boolean;
  appConnected?: boolean;
  appControlConnected?: boolean;
  /** Diagnostic export can retain this port after the App disconnects. */
  appPort?: number;
  /**
   * Channel's already-configured ICE servers (`channel.state?.iceServers`).
   * - `undefined`: channel ICE config unavailable (never injects public STUN/TURN servers).
   * - `[]`: local-only / self-hosted configuration respected without external probes.
   * - non-empty: reused as-is without adding extra servers.
   */
  iceServers?: readonly RTCIceServer[];
  /** Override for same-origin `/healthz` check when channel is not already connected. */
  checkSite?: (signal: AbortSignal) => Promise<boolean>;
  /** Optional explicit local App health check when user runs active check and App is not linked. */
  checkApp?: (signal: AbortSignal) => Promise<SelfCheckAppProbeOutcome>;
  /** Upper bound for browser ICE candidate gathering in ms (default 5000). */
  iceTimeoutMs?: number;
  /** Upper bound for active site/App probes in ms (default 5000). */
  probeTimeoutMs?: number;
  /** Injectable constructor for tests (defaults to `globalThis.RTCPeerConnection`). */
  PeerConnection?: typeof RTCPeerConnection | null;
}

const DEFAULT_ICE_TIMEOUT_MS = 5_000;
const MIN_ICE_TIMEOUT_MS = 100;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MIN_PROBE_TIMEOUT_MS = 50;

function resolvePeerConnection(context: SelfCheckContext): typeof RTCPeerConnection | null {
  const ctor = context.PeerConnection !== undefined ? context.PeerConnection : globalThis.RTCPeerConnection;
  return typeof ctor === "function" ? ctor : null;
}

/** Classify configured ICE servers by scheme only; never retain or expose server addresses or credentials. */
export function classifyIceServers(iceServers?: readonly RTCIceServer[]): IceConfigSummary {
  if (iceServers === undefined) return { source: "unavailable", mode: "none" };
  let hasStun = false;
  let hasTurn = false;
  for (const server of iceServers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const raw of urls) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (/^stuns?:/i.test(trimmed)) hasStun = true;
      else if (/^turns?:/i.test(trimmed)) hasTurn = true;
    }
  }
  const mode: IceConfigMode = hasStun && hasTurn
    ? "stun-and-turn"
    : hasTurn
      ? "turn"
      : hasStun
        ? "stun"
        : "local-only";
  return { source: "channel", mode };
}

/**
 * Passive, synchronous snapshot of already-known page, channel, App, and ICE configuration state.
 * Performs zero network requests and never creates an RTCPeerConnection.
 */
export function readPassiveSelfCheck(context: SelfCheckContext = {}): PassiveSelfCheckSnapshot {
  const channelConnection: SelfCheckChannelConnection =
    context.channelConnection ?? (context.launcher ? "not_applicable" : "closed");
  const channelGuideTopic = context.channelError
    ? (diagnoseChannelFact({ area: "error", code: context.channelError })?.topic ?? null)
    : null;
  const appState: SelfCheckAppState = context.launcher
    ? "launcher"
    : context.appConnected
      ? "connected"
      : context.appControlConnected
        ? "pending"
        : "not_connected";
  return {
    page: {
      secureContext: globalThis.isSecureContext === true,
      webAssembly: typeof WebAssembly === "object" && typeof WebAssembly.instantiate === "function",
      webrtc: resolvePeerConnection(context) !== null,
      online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
    },
    channel: {
      connection: channelConnection,
      guideTopic: channelGuideTopic,
    },
    app: {
      state: appState,
    },
    iceConfig: classifyIceServers(context.iceServers),
  };
}

function createAbortError(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

function recordCandidateObservation(candidate: RTCIceCandidate, observed: IceObservedCandidates): void {
  const type = candidate.type ?? /\btyp\s+(host|srflx|prflx|relay)\b/i.exec(candidate.candidate)?.[1]?.toLowerCase();
  if (type === "host") observed.host = true;
  else if (type === "srflx") observed.srflx = true;
  else if (type === "prflx") observed.prflx = true;
  else if (type === "relay") observed.relay = true;

  const protocol = candidate.protocol ?? /^candidate:\S+\s+\d+\s+(udp|tcp)\b/i.exec(candidate.candidate)?.[1]?.toLowerCase();
  if (protocol === "udp") observed.udp = true;
  else if (protocol === "tcp") observed.tcp = true;
}

function closePeerConnection(pc: RTCPeerConnection | null): void {
  if (!pc) return;
  try { pc.onicecandidate = null; } catch { /* Best-effort cleanup. */ }
  try { pc.onicegatheringstatechange = null; } catch { /* Best-effort cleanup. */ }
  try { pc.close(); } catch { /* Best-effort cleanup. */ }
}

async function gatherBrowserIceCandidates(
  context: SelfCheckContext,
  iceConfig: IceConfigSummary,
  signal?: AbortSignal,
): Promise<IceGatheringCheckResult> {
  if (signal?.aborted) throw createAbortError(signal);
  const observed: IceObservedCandidates = {
    host: false,
    srflx: false,
    prflx: false,
    relay: false,
    udp: false,
    tcp: false,
  };
  const PeerConnectionCtor = resolvePeerConnection(context);
  if (!PeerConnectionCtor) {
    return {
      stage: "browser-ice-gathering",
      configSource: iceConfig.source,
      configMode: iceConfig.mode,
      outcome: "webrtc-unavailable",
      observed,
      gatheringComplete: false,
      guideTopic: "webrtcBlocked",
    };
  }

  const servers = context.iceServers ? [...context.iceServers] : [];
  const timeoutMs = Math.max(MIN_ICE_TIMEOUT_MS, context.iceTimeoutMs ?? DEFAULT_ICE_TIMEOUT_MS);
  let pc: RTCPeerConnection | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gatheringComplete = false;

  try {
    pc = new PeerConnectionCtor({ iceServers: servers });
    const connection = pc;
    const settled = new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanupAbort = () => { signal?.removeEventListener("abort", onAbort); };
      const finish = () => {
        if (done) return;
        done = true;
        cleanupAbort();
        resolve();
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanupAbort();
        reject(createAbortError(signal));
      };
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      connection.onicecandidate = (event) => {
        if (done) return;
        if (!event.candidate) {
          gatheringComplete = true;
          finish();
          return;
        }
        recordCandidateObservation(event.candidate, observed);
      };
      connection.onicegatheringstatechange = () => {
        if (done) return;
        if (connection.iceGatheringState === "complete") {
          gatheringComplete = true;
          finish();
        }
      };
      timer = setTimeout(() => {
        if (connection.iceGatheringState === "complete") gatheringComplete = true;
        finish();
      }, timeoutMs);

      Promise.resolve()
        .then(() => {
          if (done) return;
          connection.createDataChannel("piik-self-check");
          return connection.createOffer();
        })
        .then((offer) => {
          if (done) return;
          return connection.setLocalDescription(offer);
        })
        .then(() => {
          if (done) return;
          if (connection.iceGatheringState === "complete") {
            gatheringComplete = true;
            finish();
          }
        })
        .catch((error) => {
          if (done) return;
          done = true;
          cleanupAbort();
          reject(signal?.aborted ? createAbortError(signal) : error);
        });
    });

    await settled;
  } catch {
    if (signal?.aborted) throw createAbortError(signal);
    return {
      stage: "browser-ice-gathering",
      configSource: iceConfig.source,
      configMode: iceConfig.mode,
      outcome: "gathering-start-failed",
      observed,
      gatheringComplete: false,
      guideTopic: null,
    };
  } finally {
    clearTimeout(timer);
    closePeerConnection(pc);
  }

  const expectsExternal = iceConfig.mode === "stun" || iceConfig.mode === "turn" || iceConfig.mode === "stun-and-turn";
  let outcome: IceGatheringOutcome;
  let guideTopic: ChannelHelpTopic | null;
  if (expectsExternal) {
    if (observed.srflx || observed.relay) {
      outcome = "external-candidates";
      guideTopic = null;
    } else if (!gatheringComplete) {
      outcome = "gathering-incomplete";
      guideTopic = null;
    } else if (observed.host) {
      outcome = "host-only-with-ice";
      guideTopic = "strictNat";
    } else {
      outcome = "no-candidates";
      guideTopic = "webrtcBlocked";
    }
  } else if (observed.host || observed.srflx || observed.relay) {
    outcome = "local-candidates-only";
    guideTopic = null;
  } else if (!gatheringComplete) {
    outcome = "gathering-incomplete";
    guideTopic = null;
  } else {
    outcome = "no-candidates";
    guideTopic = "webrtcBlocked";
  }

  return {
    stage: "browser-ice-gathering",
    configSource: iceConfig.source,
    configMode: iceConfig.mode,
    outcome,
    observed,
    gatheringComplete,
    guideTopic,
  };
}

/**
 * Run an active probe with both immediate caller cancellation (even if the probe
 * ignores its AbortSignal and hangs) and a bounded timeout that resolves to a fallback
 * so the remaining self-check results stay intact.
 */
function runBoundedProbe<T>(
  probe: (signal: AbortSignal) => Promise<T>,
  outerSignal: AbortSignal,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  if (outerSignal.aborted) return Promise.reject(createAbortError(outerSignal));
  const probeController = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      outerSignal.removeEventListener("abort", onAbort);
    };
    const finishResolve = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      probeController.abort();
      resolve(value);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const reason = createAbortError(outerSignal);
      probeController.abort(reason);
      reject(reason);
    };
    outerSignal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finishResolve(fallback);
    }, timeoutMs);

    Promise.resolve()
      .then(() => settled ? fallback : probe(probeController.signal))
      .then(
        (value) => {
          if (outerSignal.aborted) onAbort();
          else finishResolve(value);
        },
        () => {
          if (outerSignal.aborted) onAbort();
          else finishResolve(fallback);
        },
      );
  });
}

/**
 * Explicit user-triggered read-only self-check.
 * Never call automatically on dialog open or diagnostic report export.
 * Reuses live channel connection, live App status, and existing channel ICE servers.
 */
export async function runSelfCheck(
  context: SelfCheckContext = {},
  signal?: AbortSignal,
): Promise<SelfCheckResult> {
  if (signal?.aborted) throw createAbortError(signal);
  const passive = readPassiveSelfCheck(context);
  const controller = new AbortController();
  const onAbort = () => controller.abort(createAbortError(signal));
  signal?.addEventListener("abort", onAbort, { once: true });
  const probeTimeoutMs = Math.max(MIN_PROBE_TIMEOUT_MS, context.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);

  try {
    const checkSitePromise: Promise<{ status: SiteCheckStatus; guideTopic: ChannelHelpTopic | null }> =
      passive.channel.connection === "connected"
        ? Promise.resolve({ status: "reused-connected", guideTopic: null })
        : passive.channel.connection === "not_applicable"
          ? Promise.resolve({ status: "not-applicable", guideTopic: null })
          : runBoundedProbe(
              async (probeSignal) => {
                const responded = await (context.checkSite ?? currentSiteResponds)(probeSignal);
                return responded
                  ? ({ status: "responded", guideTopic: "site" } as const)
                  : ({ status: "unreachable", guideTopic: "site" } as const);
              },
              controller.signal,
              probeTimeoutMs,
              { status: "unreachable", guideTopic: "site" },
            );

    const checkAppPromise: Promise<{ status: AppCheckStatus; guideTopic: ChannelHelpTopic | null }> =
      passive.app.state === "launcher"
        ? Promise.resolve({ status: "reused-launcher", guideTopic: null })
        : passive.app.state === "connected"
          ? Promise.resolve({ status: "reused-connected", guideTopic: null })
          : passive.app.state === "pending"
            ? Promise.resolve({ status: "reused-pending", guideTopic: "app" })
            : context.checkApp
              ? runBoundedProbe(
                  async (probeSignal) => {
                    const outcome = await context.checkApp!(probeSignal);
                    if (outcome === "reachable") return { status: "reachable", guideTopic: "app" } as const;
                    if (outcome === "incompatible") return { status: "incompatible", guideTopic: "appVersion" } as const;
                    return { status: "unavailable", guideTopic: "appConnection" } as const;
                  },
                  controller.signal,
                  probeTimeoutMs,
                  { status: "unavailable", guideTopic: "appConnection" },
                )
              : Promise.resolve({ status: "not-connected", guideTopic: null });

    const [site, app, iceGathering] = await Promise.all([
      checkSitePromise,
      checkAppPromise,
      gatherBrowserIceCandidates(context, passive.iceConfig, controller.signal),
    ]);
    if (controller.signal.aborted) throw createAbortError(signal);

    const channelTopic = passive.channel.guideTopic ?? site.guideTopic;
    const topics = new Set<ChannelHelpTopic>();
    if (!passive.page.secureContext) topics.add("permissions");
    if (!passive.page.webrtc) topics.add("webrtcBlocked");
    if (!passive.page.webAssembly) topics.add("troubleshooting");
    if (channelTopic) topics.add(channelTopic);
    if (app.guideTopic) topics.add(app.guideTopic);
    if (iceGathering.guideTopic) topics.add(iceGathering.guideTopic);

    const result: SelfCheckResult = {
      page: passive.page,
      channel: {
        connection: passive.channel.connection,
        siteStatus: site.status,
        guideTopic: channelTopic,
      },
      app,
      iceGathering,
      suggestedTopics: [...topics],
    };

    debugEvent("diagnostics", "self-check-completed", {
      secureContext: result.page.secureContext,
      webAssembly: result.page.webAssembly,
      webrtc: result.page.webrtc,
      online: result.page.online,
      channelConnection: result.channel.connection,
      siteStatus: result.channel.siteStatus,
      appStatus: result.app.status,
      iceConfigSource: result.iceGathering.configSource,
      iceConfigMode: result.iceGathering.configMode,
      iceOutcome: result.iceGathering.outcome,
      iceGatheringComplete: result.iceGathering.gatheringComplete,
      iceObserved: result.iceGathering.observed,
    });

    return result;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
}
