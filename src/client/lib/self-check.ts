import { currentSiteHealth, type SiteHealth } from "../channel/site-health";
import { waitForConnectionOperation } from "../webrtc/connection-operation";
import { debugEvent } from "./debug";
import { diagnoseChannelFact, type ChannelHelpTopic } from "../ui/diagnosis";

type ChannelConnection = "connecting" | "connected" | "reconnecting" | "closed";

/** What the page already knows when the person asks for a check. */
export interface SelfCheckContext {
  channelConnection?: ChannelConnection;
  channelError?: string | null;
  appConnected?: boolean;
  appControlConnected?: boolean;
  /**
   * The channel's own ICE servers: undefined before the channel has told them, empty for a channel that uses none.
   * The check never adds a server.
   */
  iceServers?: RTCIceServer[];
}

export type SiteCheckStatus = "reused-connected" | SiteHealth;

export type AppCheckStatus =
  | "reused-connected"
  | "reused-pending"
  | "not-connected";

/** `none` when the channel has not told its servers. */
type IceConfigMode = "none" | "local-only" | "stun" | "turn" | "stun-and-turn";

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

interface IceGathering {
  configMode: IceConfigMode;
  outcome: IceGatheringOutcome;
  observed: Record<"host" | "srflx" | "prflx" | "relay" | "udp" | "tcp", boolean>;
  gatheringComplete: boolean;
}

export interface SelfCheckResult {
  page: {
    secureContext: boolean;
    webAssembly: boolean;
    webrtc: boolean;
    online: boolean;
  };
  channel: { connection: ChannelConnection; siteStatus: SiteCheckStatus };
  app: { status: AppCheckStatus };
  iceGathering: IceGathering;
  suggestedTopics: readonly ChannelHelpTopic[];
}

const ICE_LIMIT_MS = 5_000;

const outcomeTopics: Partial<Record<IceGatheringOutcome, ChannelHelpTopic>> = {
  "host-only-with-ice": "strictNat",
  "no-candidates": "webrtcBlocked",
  "webrtc-unavailable": "webrtcBlocked",
};

/** Classify configured ICE servers by scheme only; never retain or expose server addresses or credentials. */
function iceConfigMode(iceServers: SelfCheckContext["iceServers"]): IceConfigMode {
  if (!iceServers) return "none";
  const urls = iceServers.flatMap(server => server.urls);
  const stun = urls.some(url => /^\s*stuns?:/i.test(url)), turn = urls.some(url => /^\s*turns?:/i.test(url));
  return stun && turn ? "stun-and-turn" : turn ? "turn" : stun ? "stun" : "local-only";
}

/** At the limit this answers with what was found so far. An abort closes the connection, and the caller drops the answer. */
async function gatherCandidates(iceServers: SelfCheckContext["iceServers"], signal: AbortSignal): Promise<IceGathering> {
  const configMode = iceConfigMode(iceServers);
  const observed = { host: false, srflx: false, prflx: false, relay: false, udp: false, tcp: false };
  if (typeof globalThis.RTCPeerConnection !== "function") {
    return { configMode, outcome: "webrtc-unavailable", observed, gatheringComplete: false };
  }
  let pc: RTCPeerConnection | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  let gatheringComplete: boolean;
  try {
    const connection = pc = new RTCPeerConnection({ iceServers: iceServers ?? [] });
    connection.onicecandidate = ({ candidate }) => {
      // Older engines expose only the SDP text, so every engine is read by it.
      const facts = /^candidate:\S+ \d+ (udp|tcp) .* typ (host|srflx|prflx|relay)\b/i.exec(candidate?.candidate ?? "");
      for (const fact of facts?.slice(1) ?? []) observed[fact.toLowerCase() as keyof typeof observed] = true;
    };
    const gathered = new Promise<void>(resolve => {
      connection.onicegatheringstatechange = () => { if (connection.iceGatheringState === "complete") resolve(); };
    });
    const expired = new Promise<void>(resolve => { limit = setTimeout(resolve, ICE_LIMIT_MS); });
    async function gather() {
      connection.createDataChannel("piik-self-check");
      await connection.setLocalDescription(await connection.createOffer());
      await gathered;
    }
    await waitForConnectionOperation(signal, () => Promise.race([gather(), expired]));
    gatheringComplete = connection.iceGatheringState === "complete";
  } catch {
    return { configMode, outcome: "gathering-start-failed", observed, gatheringComplete: false };
  } finally {
    clearTimeout(limit);
    pc?.close();
  }

  const external = observed.srflx || observed.relay;
  const expectsExternal = configMode !== "none" && configMode !== "local-only";
  const outcome = expectsExternal && external ? "external-candidates"
    : !expectsExternal && (observed.host || external) ? "local-candidates-only"
    : !gatheringComplete ? "gathering-incomplete"
    : observed.host ? "host-only-with-ice" : "no-candidates";
  return { configMode, outcome, observed, gatheringComplete };
}

/**
 * Explicit user-triggered read-only self-check.
 * Never call automatically on dialog open or diagnostic report export.
 * Checks the site independently of the socket, reusing App status and channel ICE servers.
 */
export async function runSelfCheck(context: SelfCheckContext, signal: AbortSignal): Promise<SelfCheckResult> {
  const connection = context.channelConnection ?? "closed";
  const connected = connection === "connected";
  const page = {
    secureContext: globalThis.isSecureContext,
    webAssembly: typeof WebAssembly === "object",
    webrtc: typeof globalThis.RTCPeerConnection === "function",
    online: navigator.onLine,
  };
  // A dialog closed in this turn requests neither a site check nor an ICE offer.
  await Promise.resolve();
  signal.throwIfAborted();
  const [health, iceGathering] = await Promise.all([currentSiteHealth(signal), gatherCandidates(context.iceServers, signal)]);
  // A socket takes up to a minute to show that its network is gone.
  const siteStatus = connected && health === "responded" ? "reused-connected" : health;
  signal.throwIfAborted();

  const appStatus = context.appConnected ? "reused-connected" : context.appControlConnected ? "reused-pending" : "not-connected";
  const topics: (ChannelHelpTopic | undefined)[] = [
    diagnoseChannelFact({ area: "error", code: context.channelError })?.topic ?? (siteStatus === "reused-connected" ? undefined : "site"),
    appStatus === "reused-pending" ? "appConnection" : undefined,
    outcomeTopics[iceGathering.outcome],
  ];

  debugEvent("diagnostics", "self-check-completed", {
    ...page,
    channelConnection: connection,
    siteStatus,
    appStatus,
    iceConfigSource: iceGathering.configMode === "none" ? "unavailable" : "channel",
    iceConfigMode: iceGathering.configMode,
    iceOutcome: iceGathering.outcome,
    iceGatheringComplete: iceGathering.gatheringComplete,
    iceObserved: iceGathering.observed,
  });

  return {
    page,
    channel: { connection, siteStatus },
    app: { status: appStatus },
    iceGathering,
    suggestedTopics: [...new Set(topics.filter(topic => topic !== undefined))],
  };
}
