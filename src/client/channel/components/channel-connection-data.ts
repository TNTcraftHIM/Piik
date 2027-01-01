import { memberName, duplicateMemberNames } from "../member-name";
import type { ChannelSnapshot, ChannelTopology, ChannelUser } from "../protocol";
import { profileAvatar } from "../presentation";
import type { NativePreparation } from "../app-link";
import type { ChannelConnectionSample } from "../types";
import type { ConnectionDetail } from "../../components/living/ConnectionDetails";
import { mergeRouteEdges, type RouteGraphNode } from "../../components/living/route-tree-layout";
import type { CopyKey } from "../../ui/copy";
import { EMPTY_METRICS } from "../../types";
import { browserSampleAgeMs } from "../native-connection-metrics";

type Translate = (key: CopyKey, vars?: Record<string, string>) => string;

const proven = (proof: string | null) => proof === "forwardable" || proof === "decoded";

function hopRoute(topology: ChannelTopology, from: string, to: string): "p2p" | "sfu" {
  return from === topology.transitSession || to === topology.transitSession ? "sfu" : "p2p";
}

export function hasSelectedLocalDisplay(topology: ChannelTopology | null, sessionId: string): boolean {
  return topology?.screen?.edges.some(edge => edge.presentation && edge.selected && edge.receiver === sessionId) ?? false;
}

/** A member may appear at several endpoints in the same view. */
export function connectionMemberNames(users: ChannelSnapshot["users"], userIds: readonly string[]): Map<string, string> {
  const ids = new Set(userIds);
  const members = users.filter(user => ids.has(user.id));
  const duplicates = duplicateMemberNames(members);
  return new Map(members.map(user => [user.id, memberName(user.id, user.name, duplicates.has(user.name))]));
}

function connectionUser(state: ChannelSnapshot, sessionId: string) {
  const session = state.sessions.find(value => value.id === sessionId);
  return state.users.find(user => user.id === session?.userId);
}

function connectionSessionName(state: ChannelSnapshot, sessionId: string, t: Translate): string {
  const user = connectionUser(state, sessionId);
  return user ? memberName(user.id, user.name) : t("voice.participant");
}

/** A webpage and the App it works through are one participant: each linked endpoint gets the id that stands for its pair. */
export function linkedParticipant(state: ChannelSnapshot, topology: ChannelTopology | null,
  transitSession = topology?.transitSession): (id: string) => string {
  const whole = new Map<string, string>();
  const link = (page: string, app: string) => {
    // The site service stays infrastructure, also when one person's App provides it.
    if (app === transitSession) return;
    const id = whole.get(app) ?? whole.get(page) ?? page;
    whole.set(app, id);
    whole.set(page, id);
  };
  for (const session of state.sessions) if (session.helperSessionId) link(session.id, session.helperSessionId);
  for (const edge of topology?.screen?.edges ?? []) if (edge.presentation) link(edge.receiver, edge.sender);
  return id => whole.get(id) ?? id;
}

// A room can have no forwarding member even when direct UDP failed. Only a measured path without a TURN server is direct.
function directLabel(key: "connection.pictureDirect" | "connection.voiceDirect", name: string,
  publicationId: string, peerId: string, t: Translate, relayed: boolean | null | undefined, attempts?: readonly NativePreparation[]) {
  const unconfirmed = relayed !== false || attempts?.some(attempt => attempt.publicationId === publicationId
    && attempt.direction === "receive" && attempt.peerId === peerId && attempt.state !== "selected");
  return t(unconfirmed ? "voice.details.receiveFrom" : key, { name });
}

/** Follow the selected flow back from this page. A local App display hop is not a relay. */
export function screenRoute(state: ChannelSnapshot, topology: ChannelTopology, sessionId: string,
  publication: ChannelSnapshot["publications"][number], peerId: string, t: Translate, samples: readonly ChannelConnectionSample[], attempts?: readonly NativePreparation[]):
  { kind: "direct" | "member" | "server"; label: string } | undefined {
  const screen = topology.screen;
  if (!screen || screen.publicationId !== publication.id || screen.sourceSessionId !== publication.sessionId
    || topology.bindingId !== state.channel.rooms.find(room => room.id === publication.roomId)?.delivery?.bindingId) return;
  const incoming = new Map<string, typeof screen.edges[number] | null>();
  for (const edge of screen.edges) if (edge.selected) incoming.set(edge.receiver, incoming.has(edge.receiver) ? null : edge);
  if (incoming.get(sessionId)?.sender !== peerId) return;
  const whole = linkedParticipant(state, topology);
  if (whole(sessionId) === whole(screen.sourceSessionId)) return;
  let receiver = sessionId, relay: string | undefined, server = false, arrival: ChannelConnectionSample | undefined;
  while (receiver !== screen.sourceSessionId) {
    const edge = incoming.get(receiver);
    if (!edge || !proven(edge.proof)) return;
    incoming.delete(receiver);
    // The picture reaches this person over the network once, at this page or at its App.
    if (whole(receiver) === whole(sessionId)) arrival = samples.find(sample => sample.ownerSessionId === edge.receiver
      && sample.peerId === edge.sender && sample.publicationId === publication.id && sample.direction === "receive" && sample.media === "video");
    receiver = edge.sender;
    // The first one to forward, counted from this page, is the one the picture comes from.
    if (receiver === topology.transitSession) server ||= !relay;
    else if (whole(receiver) !== whole(sessionId) && whole(receiver) !== whole(screen.sourceSessionId)) relay ??= receiver;
  }
  if (server) return { kind: "server", label: t("connection.pictureViaServer") };
  if (!relay) return { kind: "direct", label: directLabel("connection.pictureDirect",
    connectionSessionName(state, screen.sourceSessionId, t), publication.id, screen.sourceSessionId, t, arrival?.metrics.relayed, attempts) };
  const participant = whole(relay);
  const user = state.sessions.find(session => whole(session.id) === participant);
  if (user) return { kind: "member", label: t("connection.pictureViaMember", { name: connectionSessionName(state, user.id, t) }) };
}

function currentFlow(state: ChannelSnapshot, sample: ChannelConnectionSample) {
  const pair = state.pairs.find(pair => pair.id === sample.pairId && pair.peerId === sample.peerId);
  const flows = sample.direction === "send" ? pair?.outgoing : pair?.incoming;
  return flows?.find(flow => flow.id === sample.flowId && flow.publicationId === sample.publicationId && flow.selected);
}

export function freshAge(age: number | undefined): boolean {
  return age !== undefined && Number.isFinite(age) && age >= 0 && age <= MAX_FRESH_SAMPLE_AGE_MS;
}

function voiceHelper(page: ChannelSnapshot["sessions"][number] | undefined, transitSession: string | null | undefined) {
  return page?.helperSessionId === transitSession ? undefined : page?.helperSessionId;
}

function localVoiceLabel(sample: ChannelConnectionSample, pageId: string): CopyKey {
  if (sample.ownerSessionId === pageId) {
    return sample.direction === "send" ? "connection.localVoiceToApp" : "connection.localVoiceFromApp";
  }
  return sample.direction === "send" ? "connection.localVoiceToBrowser" : "connection.localVoiceFromBrowser";
}

/** Resolve the one network hop behind a page's voice sample, excluding local App delivery. */
export function voiceNetworkSample(
  state: ChannelSnapshot,
  pageSample: ChannelConnectionSample,
  samples: readonly ChannelConnectionSample[],
  transitSession: string | null | undefined,
  unavailable: readonly string[] = [],
): ChannelConnectionSample | undefined {
  if (!pageSample.selected || pageSample.direction !== "receive" || pageSample.media !== "audio"
    || !freshAge(pageSample.sampleAgeMs) || unavailable.includes("connection.browserMetricsUnavailable")) return;
  const flow = currentFlow(state, pageSample);
  const listener = state.sessions.find(session => session.id === pageSample.ownerSessionId);
  if (!flow || !listener || !state.publications.some(item => item.id === flow.publicationId && item.kind === "voice")) return;
  if (pageSample.peerId !== voiceHelper(listener, transitSession)) return pageSample;

  // Voice carriage has no screen presentation flag. Match the exact upstream lease.
  if (!flow.inputFlowId || unavailable.includes("connection.appMetricsUnavailable")) return;
  const inputs = samples.filter(item => item.ownerSessionId === pageSample.peerId && item.flowId === flow.inputFlowId
    && item.publicationId === flow.publicationId && item.selected && item.direction === "receive" && item.media === "audio");
  if (inputs.length !== 1) return;
  const input = inputs[0]!;
  if (freshAge(input.sampleAgeMs) && input.peerId !== listener.id && input.peerId !== input.ownerSessionId) return input;
}

/** Personal voice stats follow subscriptions, never a relay's unrelated inputs or forwarded outputs. */
export function personalVoiceRows(state: ChannelSnapshot, sessionId: string, roomId: string,
  playing: readonly ChannelSnapshot["publications"][number][], joined: boolean, samples: readonly ChannelConnectionSample[],
  transitSession: string | null | undefined, unavailable: readonly string[], t: Translate) {
  const members = connectionMemberNames(state.users, playing.map(publication => publication.userId));
  const sources = new Map(playing.map(publication => [publication.id, publication]));
  const own = new Set(state.publications.filter(publication => publication.kind === "voice"
    && publication.sessionId === sessionId && publication.roomId === roomId).map(publication => publication.id));
  const received: { page: ChannelConnectionSample; network: ChannelConnectionSample }[] = [];
  const receiveRows: ConnectionDetail[] = [];
  const sends: ChannelConnectionSample[] = [];
  for (const page of samples) {
    if (page.media !== "audio" || !page.selected) continue;
    if (page.direction === "send") {
      if (joined && own.has(page.publicationId)) sends.push(page);
      continue;
    }
    const source = sources.get(page.publicationId);
    if (!source || page.ownerSessionId !== sessionId) continue;
    const network = voiceNetworkSample(state, page, samples, transitSession, unavailable);
    if (!network) continue;
    const [row] = channelConnectionRows(state, sessionId, null, [network], t, transitSession);
    if (!row) continue;
    received.push({ page, network });
    receiveRows.push({ ...row, label: members.get(source.userId) ?? t("voice.participant") });
  }
  const sendRows = channelConnectionRows(state, sessionId, null, sends, t, transitSession).filter(row => !row.detailOnly);
  return { receiveRows, sendRows, single: received.length === 1 && playing.length === 1 ? received[0] : undefined };
}

/** How a voice this page hears reaches it, from the page's sample and the network hop behind it. */
export function voiceRouteLabel(
  state: ChannelSnapshot,
  transitSession: string | null | undefined,
  { page, network }: { page: ChannelConnectionSample; network: ChannelConnectionSample },
  t: Translate, attempts?: readonly NativePreparation[],
): string | undefined {
  if (transitSession === undefined) return;
  const peer = network.peerId;
  if (peer === transitSession) return t("connection.voiceViaServer");
  const publication = state.publications.find(item => item.id === page.publicationId);
  const listener = state.sessions.find(session => session.id === page.ownerSessionId);
  const sender = state.sessions.find(session => session.id === peer);
  const source = state.sessions.find(session => session.id === publication?.sessionId);
  if (!source || !listener || !sender || sender.userId === listener.userId) return;
  const direct = peer === source.id || peer === source.helperSessionId;
  const name = connectionMemberNames(state.users, state.sessions.map(session => session.userId)).get(sender.userId);
  if (name) return direct ? directLabel("connection.voiceDirect", name, page.publicationId, peer, t, network.metrics.relayed, attempts)
    : t("connection.voiceViaMember", { name });
}

export function channelConnectionGraph(state: ChannelSnapshot, roomId: string, sessionId: string,
  topology: ChannelTopology, t: Translate, profiles?: ReadonlyMap<string, ChannelUser>) {
  const screen = topology.screen;
  const whole = linkedParticipant(state, topology);
  const edges = mergeRouteEdges(screen ? screen.edges.map(edge => ({
    from: edge.sender, to: edge.receiver, selected: edge.selected,
    ready: proven(edge.proof),
    route: hopRoute(topology, edge.sender, edge.receiver),
  })) : topology.pairs.map(pair => ({ from: pair.first, to: pair.second, selected: true, ready: pair.confirmed })),
  !screen, whole);
  const members = new Map<string, string[]>();
  for (const id of screen ? [screen.sourceSessionId, ...screen.edges.flatMap(edge => [edge.sender, edge.receiver])]
    : topology.sessionIds) {
    const endpoints = members.get(whole(id)) ?? [];
    if (!endpoints.includes(id)) members.set(whole(id), [...endpoints, id]);
  }
  const ids = [...members.keys()];
  const room = state.channel.rooms.find(room => room.id === roomId);
  const sessionUsers = new Map(state.sessions.map(session => [session.id, session.userId]));
  const identity = (id: string) => members.get(id)!.map(endpoint => sessionUsers.get(endpoint)).find(userId => userId);
  const people = ids.filter(id => id !== topology.transitSession && identity(id));
  const userIds = [...new Set(people.map(id => identity(id)!))];
  const names = connectionMemberNames(state.users, userIds);
  const users = new Map(state.users.map(user => [user.id, user]));
  const groups = new Map(userIds.map(userId => [userId, people.filter(id => identity(id) === userId).sort()]));
  const roomMembers = new Set(room?.participantSessionIds);
  const nodes = ids.map((id, index): RouteGraphNode => {
    if (id === topology.transitSession) return { id, identity: id, kind: "sfu", label: t(screen ? "connection.siteForwarding" : "connection.siteService") };
    const endpoints = members.get(id)!;
    const you = endpoints.includes(sessionId);
    const userId = identity(id);
    if (!userId) return { id, kind: "endpoint", you, label: t("connection.endpoint", { number: String(index + 1) }) };
    const siblings = groups.get(userId)!;
    // A person's separate devices stay separate endpoints; so does one that carries for the room without hosting it or being in it.
    const showEndpoint = siblings.length > 1
      || !endpoints.some(endpoint => endpoint === room?.delivery?.hostSessionId || roomMembers.has(endpoint));
    const user = users.get(userId);
    return { id, identity: userId, avatar: user ? profileAvatar(user, profiles?.get(userId)) ?? undefined : undefined,
      kind: "person",
      ...(showEndpoint ? { endpointLabel: t("connection.endpoint", { number: String(siblings.indexOf(id) + 1) }) } : {}),
      you, owner: userId === room?.creatorId, label: names.get(userId) ?? t("voice.participant") };
  });
  return { nodes, rootId: screen ? whole(screen.sourceSessionId) : null, edges,
    flowing: !!screen && !state.publications.find(publication => publication.id === screen.publicationId)?.paused };
}

export const MAX_FRESH_SAMPLE_AGE_MS = 5_000;

/** Which of a picture's two samples a line reads, and that a sample is too old to describe the present. */
function sampleNote(t: Translate, sample: CopyKey | undefined, age: number | undefined): string | undefined {
  return [sample, age === undefined || freshAge(age) ? undefined : "connection.sampleStale" as const]
    .flatMap(key => key ? [t(key)] : []).join(" · ") || undefined;
}

/** Reference ranges apply only to fresh, measured, single remote receive hops. */
export function isFreshRemoteReceiveRow(row: ConnectionDetail, unavailable: readonly string[]): boolean {
  if (row.detailOnly || row.localDisplay || row.direction !== "receive") return false;
  if (!freshAge(row.sampleAgeMs)) return false;
  if (row.source === "browser" && unavailable.includes("connection.browserMetricsUnavailable")) return false;
  if (row.source === "app" && unavailable.includes("connection.appMetricsUnavailable")) return false;
  return true;
}

/** Whether a picture's hop only brings an App's output to its page. This page's own flows say it at once, for itself and for
 *  the App input its picture comes from. The App's other hops stay unknown until the room's topology names them. */
function displayHop(state: ChannelSnapshot, sessionId: string, topology: ChannelTopology | null, sample: ChannelConnectionSample): boolean | undefined {
  if (sample.ownerSessionId === sessionId) return !!currentFlow(state, sample)?.presentation;
  if (state.pairs.some(pair => pair.peerId === sample.ownerSessionId && pair.incoming.some(flow => flow.selected && flow.presentation
    && flow.publicationId === sample.publicationId && flow.inputFlowId === sample.flowId))) return false;
  const [from, to] = sample.direction === "send" ? [sample.ownerSessionId, sample.peerId] : [sample.peerId, sample.ownerSessionId];
  return topology?.screen ? topology.screen.publicationId === sample.publicationId
    && topology.screen.edges.some(edge => edge.presentation && edge.sender === from && edge.receiver === to) : undefined;
}

export function channelConnectionRows(state: ChannelSnapshot, sessionId: string,
  topology: ChannelTopology | null, samples: readonly ChannelConnectionSample[], t: Translate,
  transitSession = topology?.transitSession): ConnectionDetail[] {
  const helper = voiceHelper(state.sessions.find(session => session.id === sessionId), transitSession);
  const whole = linkedParticipant(state, topology, transitSession);
  const duplicates = duplicateMemberNames(state.users);
  return samples.flatMap(sample => {
    const publication = state.publications.find(publication => publication.id === sample.publicationId);
    if (!publication || sample.ownerSessionId === sessionId && !currentFlow(state, sample)) return [];
    const sameFlow = (other: ChannelConnectionSample) => other.ownerSessionId === sample.ownerSessionId
      && other.connectionId === sample.connectionId && other.flowId === sample.flowId
      && other.direction === sample.direction && other.selected === sample.selected;
    const video = publication.kind === "screen" ? samples.find(other => other.media === "video" && sameFlow(other)) : undefined;
    const sourceSound = publication.kind === "screen" ? samples.find(other => other.media === "audio" && sameFlow(other)) : undefined;
    if (sourceSound === sample && video) return [];
    const metrics = sourceSound && (!video || video === sample) ? { ...(sample.media === "video" ? sample.metrics : { ...EMPTY_METRICS, rttMs: sample.metrics.rttMs, availableOutgoingKbps: sample.metrics.availableOutgoingKbps }),
      audioBitrateKbps: sourceSound.metrics.audioBitrateKbps, audioCodec: sourceSound.metrics.audioCodec,
      audioPacketLossPercent: sourceSound.metrics.audioPacketLossPercent, audioJitterMs: sourceSound.metrics.audioJitterMs } : sample.metrics;
    const from = sample.direction === "send" ? sample.ownerSessionId : sample.peerId;
    const to = sample.direction === "send" ? sample.peerId : sample.ownerSessionId;
    // The page and its App both measure their handoff, for the microphone as well as playback.
    const localVoice = publication.kind === "voice"
      && ((from === sessionId && to === helper) || (from === helper && to === sessionId));
    const localDisplay = publication.kind === "screen" ? displayHop(state, sessionId, topology, sample) : false;
    // The selected presentation names the upstream it actually consumes. A preparing
    // route for the same publication has no claim to the current page's playback.
    // Like source audio, page playback belongs to the flow and appears once.
    const display = sample.ownerSessionId !== sessionId && sample.selected
      && sample.direction === "receive" && sample.media === "video"
      ? samples.find(other => {
        if (other.ownerSessionId !== sessionId || other.peerId !== to || !other.selected
          || other.publicationId !== sample.publicationId || other.direction !== "receive" || other.media !== "video") return false;
        const flow = currentFlow(state, other);
        return flow?.presentation && flow.inputFlowId === sample.flowId;
      })
      : undefined;
    // A page consumes a flow. Multiple selected encodings of it have no per-layer playback binding.
    const shared = display && samples.some(other => other !== sample && other.media === "video" && sameFlow(other));
    const displayAge = display && browserSampleAgeMs(display);
    const source = connectionSessionName(state, publication.sessionId, t);
    const transit = sample.peerId === transitSession;
    const user = transit || localVoice ? undefined : connectionUser(state, sample.peerId);
    const peer = transit ? t("host.topology.relay") : user ? memberName(user.id, user.name) : t("voice.participant");
    const label = localDisplay ? t("connection.localDisplay")
      : localVoice ? t(localVoiceLabel(sample, sessionId))
      : sample.direction === "receive" ? (transit ? t("connection.fromRelay") : t("voice.details.receiveFrom", { name: peer }))
      : whole(publication.sessionId) !== whole(sample.ownerSessionId) ? t("voice.details.forwardTo", { source, name: peer })
      : transit ? t("connection.toRelay") : t("voice.details.sendTo", { name: peer });
    return [{ key: `${sample.ownerSessionId}/${sample.flowId}/${sample.metrics.rtpStatsId}`, connectionId: sample.connectionId,
      media: publication.kind === "voice" ? "audio" : "video", direction: sample.direction,
      note: sampleNote(t, display && !shared ? "connection.networkSample" : undefined, sample.sampleAgeMs),
      sampleAgeMs: sample.sampleAgeMs,
      localDisplay: localDisplay || undefined,
      source: sample.ownerSessionId === sessionId ? "browser" : "app",
      route: topology && !localDisplay && !localVoice ? hopRoute(topology, from, to) : undefined, label, metrics,
      peer: user?.name && !duplicates.has(user.name) ? peer : undefined,
      ...(shared ? { summaryPresentation: video === sample ? display.metrics : null } : display && { presentation: { metrics: display.metrics, flowId: display.flowId, connectionId: display.connectionId,
        sampleAgeMs: displayAge, note: sampleNote(t, "connection.localDisplaySample", displayAge) } }),
      detailOnly: localVoice || localDisplay !== false || !sample.selected || undefined }];
  });
}
