import { memberName, duplicateMemberNames } from "../member-name";
import type { ChannelSnapshot, ChannelTopology, ChannelUser } from "../protocol";
import { profileAvatar } from "../presentation";
import type { ChannelConnectionSample } from "../types";
import type { ConnectionDetail } from "../../components/living/ConnectionDetails";
import { mergeRouteEdges, type RouteGraphNode } from "../../components/living/route-tree-layout";
import type { CopyKey } from "../../ui/copy";
import { EMPTY_METRICS } from "../../types";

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

function connectionSessionName(state: ChannelSnapshot, sessionId: string, t: Translate): string {
  const session = state.sessions.find(value => value.id === sessionId);
  const user = state.users.find(user => user.id === session?.userId);
  return user ? memberName(user.id, user.name) : t("voice.participant");
}

/** A webpage and the App it works through are one participant: each linked endpoint gets the id that stands for its pair. */
export function linkedParticipant(state: ChannelSnapshot, topology: ChannelTopology | null): (id: string) => string {
  const whole = new Map<string, string>();
  const link = (page: string, app: string) => {
    // The site service stays infrastructure, also when one person's App provides it.
    if (app === topology?.transitSession) return;
    const id = whole.get(app) ?? whole.get(page) ?? page;
    whole.set(app, id);
    whole.set(page, id);
  };
  for (const session of state.sessions) if (session.helperSessionId) link(session.id, session.helperSessionId);
  for (const edge of topology?.screen?.edges ?? []) if (edge.presentation) link(edge.receiver, edge.sender);
  return id => whole.get(id) ?? id;
}

/** Follow the selected flow back from this page. A local App display hop is not a relay. */
export function screenRouteLabel(state: ChannelSnapshot, topology: ChannelTopology, sessionId: string,
  publication: ChannelSnapshot["publications"][number], peerId: string, t: Translate): string | undefined {
  const screen = topology.screen;
  if (!screen || screen.publicationId !== publication.id || screen.sourceSessionId !== publication.sessionId
    || topology.bindingId !== state.channel.rooms.find(room => room.id === publication.roomId)?.delivery?.bindingId) return;
  const incoming = new Map<string, typeof screen.edges[number] | null>();
  for (const edge of screen.edges) if (edge.selected) incoming.set(edge.receiver, incoming.has(edge.receiver) ? null : edge);
  if (incoming.get(sessionId)?.sender !== peerId) return;
  const whole = linkedParticipant(state, topology);
  if (whole(sessionId) === whole(screen.sourceSessionId)) return;
  let receiver = sessionId, relay: string | undefined, server = false;
  while (receiver !== screen.sourceSessionId) {
    const edge = incoming.get(receiver);
    if (!edge || !proven(edge.proof)) return;
    incoming.delete(receiver);
    receiver = edge.sender;
    if (receiver === topology.transitSession) server = true;
    else if (whole(receiver) !== whole(sessionId) && whole(receiver) !== whole(screen.sourceSessionId)) relay ??= receiver;
  }
  if (server) return t("connection.pictureViaServer");
  if (!relay) return t("connection.pictureDirect", { name: connectionSessionName(state, screen.sourceSessionId, t) });
  const participant = whole(relay);
  const user = state.sessions.find(session => whole(session.id) === participant);
  if (user) return t("connection.pictureViaMember", { name: connectionSessionName(state, user.id, t) });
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
  return { nodes, rootId: screen ? whole(screen.sourceSessionId) : null, edges };
}

export function channelConnectionRows(state: ChannelSnapshot, sessionId: string,
  topology: ChannelTopology | null, samples: readonly ChannelConnectionSample[], t: Translate): ConnectionDetail[] {
  const whole = linkedParticipant(state, topology);
  const presents = (sender: string, receiver: string, publicationId: string) => topology?.screen?.publicationId === publicationId
    ? topology.screen.edges.find(edge => edge.presentation && edge.sender === sender && edge.receiver === receiver) : undefined;
  // The page's own sample counts while its flow is the selected one.
  const currentFlow = (sample: ChannelConnectionSample) => {
    const pair = state.pairs.find(pair => pair.id === sample.pairId && pair.peerId === sample.peerId);
    const flows = sample.direction === "send" ? pair?.outgoing : pair?.incoming;
    return flows?.find(flow => flow.id === sample.flowId && flow.publicationId === sample.publicationId && flow.selected);
  };
  return samples.flatMap(sample => {
    const publication = state.publications.find(publication => publication.id === sample.publicationId);
    if (!publication || sample.ownerSessionId === sessionId && !currentFlow(sample)) return [];
    const video = publication.kind === "screen" ? samples.find(other => other.connectionId === sample.connectionId
      && other.flowId === sample.flowId && other.direction === sample.direction && other.media === "video") : undefined;
    const sourceSound = publication.kind === "screen" ? samples.find(other => other.connectionId === sample.connectionId
      && other.flowId === sample.flowId && other.direction === sample.direction && other.media === "audio") : undefined;
    if (sourceSound === sample && video) return [];
    const metrics = sourceSound && (!video || video === sample) ? { ...(sample.media === "video" ? sample.metrics : { ...EMPTY_METRICS, rttMs: sample.metrics.rttMs, availableOutgoingKbps: sample.metrics.availableOutgoingKbps }),
      audioBitrateKbps: sourceSound.metrics.audioBitrateKbps, audioCodec: sourceSound.metrics.audioCodec,
      audioPacketLossPercent: sourceSound.metrics.audioPacketLossPercent, audioJitterMs: sourceSound.metrics.audioJitterMs } : sample.metrics;
    const from = sample.direction === "send" ? sample.ownerSessionId : sample.peerId;
    const to = sample.direction === "send" ? sample.peerId : sample.ownerSessionId;
    const localDisplay = presents(from, to, sample.publicationId);
    // The selected presentation names the upstream it actually consumes. A preparing
    // route for the same publication has no claim to the current page's playback.
    // Like source audio, page playback belongs to the flow and appears once.
    const display = sample.ownerSessionId !== sessionId && sample.selected
      && sample.direction === "receive" && video === sample
      && presents(to, sessionId, sample.publicationId)?.selected
      ? samples.find(other => {
        if (other.ownerSessionId !== sessionId || other.peerId !== to || !other.selected
          || other.publicationId !== sample.publicationId || other.direction !== "receive" || other.media !== "video") return false;
        const flow = currentFlow(other);
        return flow?.presentation && flow.inputFlowId === sample.flowId;
      })
      : undefined;
    // Browser RTCStats uses performance.timeOrigin + now; Native timestamps use
    // their own connection clock and retain the age reported by that runtime.
    const displayAge = display && (display.sampleAgeMs ?? (display.metrics.sampleTimestampMs === null ? undefined
      : Math.max(0, performance.timeOrigin + performance.now() - display.metrics.sampleTimestampMs)));
    const source = connectionSessionName(state, publication.sessionId, t);
    const peer = sample.peerId === topology?.transitSession ? t("connection.siteForwarding") : connectionSessionName(state, sample.peerId, t);
    const label = localDisplay ? t("connection.localDisplay")
      : sample.direction === "receive" ? t("voice.details.receiveFrom", { name: peer })
      : whole(publication.sessionId) !== whole(sample.ownerSessionId) ? t("voice.details.forwardTo", { source, name: peer })
      : t("voice.details.sendTo", { name: peer });
    // Without picture topology, a sample may be the App's local display hop.
    return [{ key: `${sample.ownerSessionId}/${sample.flowId}/${sample.metrics.rtpStatsId}`, connectionId: sample.connectionId,
      media: publication.kind === "voice" ? "audio" : "video", direction: sample.direction,
      note: sample.sampleAgeMs === undefined ? undefined : t(display ? "connection.networkSampleAge" : "connection.streamSampleAge", { ms: String(Math.round(sample.sampleAgeMs)) }),
      route: topology && !localDisplay ? hopRoute(topology, from, to) : undefined, label, metrics,
      ...(display && { presentation: { metrics: display.metrics, flowId: display.flowId, connectionId: display.connectionId,
        sampleAgeMs: displayAge, note: displayAge === undefined ? undefined : t("connection.displaySampleAge", { ms: String(Math.round(displayAge)) }) } }),
      detailOnly: publication.kind === "screen" && !topology?.screen || !!localDisplay || !sample.selected || undefined }];
  });
}
