import { PRODUCT_VERSION } from "../channel/product-version";
import { useMemo, useState } from "react";
import type { z } from "zod";
import { ChannelConnectionReport, ChannelConnections } from "../channel/components/ChannelConnections";
import { snapshotSchema, type ChannelTopology, type ChannelUser } from "../channel/protocol";
import type { ChannelConnectionSample, ChannelController } from "../channel/types";
import { Chip } from "../components/living/primitives";
import { EMPTY_METRICS } from "../types";
import { useCopy } from "../ui/copy";
import { PREVIEW_METRICS } from "./preview-metrics";
import { QUALITY_PROFILES, screenVideoSettings } from "../media/quality";
import { DEFAULT_RELAY_CAPACITY, DEFAULT_ROOM_VOICE_BITRATE } from "../../shared/core-limits";

type ConnectionPreviewMode = "room" | "room-links" | "voice" | "voice-single" | "stale" | "both" | "app" | "unwatched" | "host-endpoints" | "multiple-endpoints" | "site-forwarding" | "sfu-branches";
export function channelConnectionPreview(mode: ConnectionPreviewMode, longNames = false) {
  const forwarding = mode === "site-forwarding";
  const sfuBranches = mode === "sfu-branches";
  const voiceSingle = mode === "voice-single";
  const stale = mode === "stale";
  if (forwarding || sfuBranches || stale) mode = "both";
  if (voiceSingle) mode = "voice";
  const roomOnly = mode === "room" || mode === "room-links";
  const participants = roomOnly ? ["host", "self", "friend", "app"] : ["host", "self", "friend"];
  const state = snapshotSchema.parse({
    channel: { id: "domain", name: "Friends", icon: "couch", ownerId: "host-user", roomCreationPolicy: "ordinary", askUnnamedMemberName: false, hostingMode: "lightweight", historyWindow: 100, userCount: 3,
      rooms: [{ id: "room", name: "Living room", icon: "couch", creatorId: "host-user", access: "public", hidden: false,
        hasPassword: false, can: ["read"], participantSessionIds: participants,
        voiceBitrate: DEFAULT_ROOM_VOICE_BITRATE, relayCapacity: DEFAULT_RELAY_CAPACITY,
        fileActivity: [],
        available: true, reading: true, lastMessageSeq: 0, capabilities: { attachments: true },
        delivery: { hostSessionId: "host", bindingId: "binding" } }] },
    users: [{ id: "host-user", name: longNames ? "Host with a very long display name" : "Momo", version: "0".repeat(64) },
      { id: "self-user", name: "Nori", version: "0".repeat(64) }, { id: "friend-user", name: "Kiki", version: "0".repeat(64) }],
    sessions: ["host", "self", "friend", "app"].map(id => ({ id, userId: id === "app" ? "self-user" : `${id}-user`, online: true, ...PRODUCT_VERSION })),
    publications: roomOnly ? [] : [
      ...["host", "self", "friend"].map(id => ({ audience: [], id: `voice-${id}`, roomId: "room", sessionId: id, userId: `${id}-user`, kind: "voice" as const, paused: false })),
      ...(mode === "voice" ? [] : ["host", "self"].map(id => ({ audience: [], id: `screen-${id}`, roomId: "room", sessionId: id, userId: `${id}-user`, kind: "screen" as const, source: { kind: "screen" as const, name: null }, title: null, videoSettings: screenVideoSettings(QUALITY_PROFILES["1080p30"]), paused: false }))),
    ], voice: roomOnly ? [] : ["host", "self", "friend"].map(sessionId => ({
      sessionId, roomId: "room", muted: false, deafened: false,
    })), subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
  } satisfies z.input<typeof snapshotSchema>);
  if (mode === "room-links") state.sessions.find(session => session.id === "self")!.helperSessionId = "app";
  const topology: ChannelTopology = { bindingId: "binding", transitSession: null,
    sessionIds: [], pairs: roomOnly ? [] : [
      { first: "friend", second: "host", confirmed: true }, { first: "host", second: "self", confirmed: true },
    ], screen: mode === "app" ? { publicationId: "screen-host", sourceSessionId: "host", edges: [
    { sender: "host", receiver: "app", selected: true, proof: "forwardable", presentation: false },
    { sender: "app", receiver: "self", selected: true, proof: "decoded", presentation: true },
    { sender: "app", receiver: "friend", selected: false, proof: null, presentation: false },
  ] } : mode === "both" || mode === "unwatched" ? { publicationId: "screen-host", sourceSessionId: "host", edges: mode === "unwatched" ? [] : [
    { sender: "host", receiver: "self", selected: true, proof: "decoded", presentation: false },
    { sender: "self", receiver: "friend", selected: true, proof: "decoded", presentation: false },
  ] } : null };
  const metric = (publicationId: string, peerId: string, direction: "send" | "receive", media: "video" | "audio", ownerSessionId = "self"): ChannelConnectionSample => ({
    pairId: `pair-${peerId}`, flowId: `${publicationId}-${direction}`, publicationId, peerId, direction, media,
    ownerSessionId, sampleAgeMs: ownerSessionId === "app" ? 125 : 25, connectionId: `${ownerSessionId}/pair-${peerId}`, selected: true,
    metrics: media === "video" ? { ...(ownerSessionId === "self" ? PREVIEW_METRICS : { ...EMPTY_METRICS,
      bitrateKbps: 7200, rttMs: 24, packetLossPercent: .2, codec: "video/h264", availableOutgoingKbps: 10_000 }), rtpStatsId: publicationId, relayed: false }
      : { ...EMPTY_METRICS, rtpStatsId: publicationId, relayed: false, bitrateKbps: 48, audioBitrateKbps: 48,
        rttMs: 24, jitterMs: 1.2, packetLossPercent: .2, audioCodec: "audio/opus",
        ...(direction === "receive" && { intervalPacketsReceived: 998, intervalPacketsLost: 2 }) },
  });
  if (forwarding || sfuBranches) {
    state.sessions.push({ ...state.sessions.find(session => session.id === "host")!, id: "site-service" });
    topology.transitSession = "site-service";
    if (sfuBranches) {
      state.users.push({ id: "guest-user", name: "Rin", version: "0".repeat(64) });
      state.sessions.push({ id: "guest", userId: "guest-user", online: true, ...PRODUCT_VERSION });
      state.channel.userCount++;
      state.channel.rooms[0].participantSessionIds.push("guest");
      topology.screen!.edges = [
        { sender: "host", receiver: "site-service", selected: true, proof: "forwardable", presentation: false },
        { sender: "site-service", receiver: "self", selected: true, proof: "decoded", presentation: false },
        { sender: "site-service", receiver: "friend", selected: false, proof: null, presentation: false },
        { sender: "site-service", receiver: "guest", selected: true, proof: "decoded", presentation: false },
      ];
    } else {
      const path = ["host", "site-service", "self", "friend"];
      topology.screen!.edges = path.slice(1).map((receiver, index) => ({ sender: path[index], receiver, selected: true,
        proof: "forwardable", presentation: false }));
    }
    topology.pairs = [];
  }
  if (mode === "host-endpoints") {
    // The site owner stays separate; one room owner has an App and a webpage.
    state.channel.rooms[0].creatorId = "self-user";
    state.channel.rooms[0].delivery!.hostSessionId = "app";
    topology.pairs = [];
    topology.screen = { publicationId: "screen-self", sourceSessionId: "app", edges: [
      { sender: "app", receiver: "self", selected: true, proof: "decoded", presentation: true },
      { sender: "app", receiver: "friend", selected: true, proof: "forwardable", presentation: false },
    ] };
    state.publications.find(value => value.id === "screen-self")!.sessionId = "app";
  }
  if (mode === "multiple-endpoints") {
    state.sessions.push({ ...state.sessions.find(value => value.id === "friend")!, id: "friend-app" });
    topology.screen = { publicationId: "screen-host", sourceSessionId: "host", edges: [
      { sender: "host", receiver: "app", selected: true, proof: "forwardable", presentation: false },
      { sender: "app", receiver: "self", selected: true, proof: "decoded", presentation: true },
      { sender: "app", receiver: "friend-app", selected: true, proof: "forwardable", presentation: false },
      { sender: "friend-app", receiver: "friend", selected: true, proof: "decoded", presentation: true },
    ] };
  }
  if (mode === "room-links") {
    state.users.push({ id: "guest-user", name: "Rin", version: "0".repeat(64) });
    state.sessions.push({ id: "guest", userId: "guest-user", online: true, ...PRODUCT_VERSION });
    state.channel.userCount++;
    state.channel.rooms[0].participantSessionIds.push("guest");
    topology.pairs = [
      { first: "app", second: "host", confirmed: false },
      { first: "friend", second: "host", confirmed: true },
      { first: "friend", second: "self", confirmed: true },
      { first: "host", second: "self", confirmed: true },
    ];
  }
  const screens: NonNullable<ChannelTopology["screen"]>[] = topology.screen ? [topology.screen] : [];
  // Only the App example has an active viewer for the page's own share.
  if (state.publications.some(item => item.id === "screen-self" && item.sessionId === "self")) {
    screens.push({ publicationId: "screen-self", sourceSessionId: "self", edges: mode === "app"
      ? [{ sender: "self", receiver: "friend", selected: true, proof: "decoded", presentation: false }] : [] });
  }
  const graphOnly = mode === "host-endpoints" || mode === "multiple-endpoints";
  const voicePeer = topology.transitSession ?? "host";
  const metrics: ChannelConnectionSample[] = roomOnly || graphOnly ? [] : [
    metric("voice-host", voicePeer, "receive", "audio"),
    ...(voiceSingle ? [] : [metric("voice-friend", voicePeer, "receive", "audio")]),
    metric("voice-self", voicePeer, "send", "audio"),
  ];
  // Preparing edges establish physical pairs but only selected edges carry samples.
  for (const screen of screens) for (const { sender, receiver, selected } of screen.edges) {
    const [first, second] = [sender, receiver].sort();
    if (!topology.pairs.some(pair => pair.first === first && pair.second === second)) {
      topology.pairs.push({ first, second, confirmed: true });
    }
    if (!selected || graphOnly) continue;
    if (receiver === "self" || receiver === "app") metrics.push(metric(screen.publicationId, sender, "receive", "video", receiver));
    if (sender === "self" || sender === "app") metrics.push(metric(screen.publicationId, receiver, "send", "video", sender));
  }
  if (stale) for (const sample of metrics) sample.sampleAgeMs = 9_000;
  for (const sample of metrics.filter(sample => sample.ownerSessionId === "self")) {
    let pair = state.pairs.find(pair => pair.id === sample.pairId);
    if (!pair) {
      pair = { id: sample.pairId, peerId: sample.peerId, canReceiveVideoLayers: false, rooms: ["room"], incoming: [], outgoing: [] };
      state.pairs.push(pair);
    }
    const presentation = sample.direction === "receive" && topology.screen?.publicationId === sample.publicationId && topology.screen.edges.some(edge =>
      edge.presentation && edge.sender === sample.peerId && edge.receiver === "self");
    (sample.direction === "send" ? pair.outgoing : pair.incoming).push({ id: sample.flowId,
      publicationId: sample.publicationId, selected: true,
      inputFlowId: presentation ? metrics.find(upstream => upstream.ownerSessionId === sample.peerId
        && upstream.publicationId === sample.publicationId && upstream.direction === "receive")?.flowId ?? null : null,
      ...(presentation && { presentation: true }) });
  }
  const room = state.channel.rooms[0];
  topology.sessionIds = [...new Set([...room.participantSessionIds, room.delivery!.hostSessionId,
    ...topology.pairs.flatMap(pair => [pair.first, pair.second])])].sort();
  const profiles = new Map<string, ChannelUser>();
  if (mode === "multiple-endpoints") {
    const friend = state.users.find(user => user.id === "friend-user")!;
    profiles.set(friend.id, { ...friend, avatar: "/favicon.png" });
  }
  return { state, topology, screens, profiles, metrics, roomId: "room", sessionId: "self" };
}

function previewController(mode: ConnectionPreviewMode, longNames: boolean) {
  const { state, topology, screens, profiles, metrics, roomId, sessionId } = channelConnectionPreview(mode, longNames);
  if ((mode === "both" || mode === "app" || mode === "stale") && !state.subscriptions.includes("screen-host")) {
    state.subscriptions.push("screen-host");
  }
  const browserSamples = metrics.filter(sample => sample.ownerSessionId === sessionId);
  const playing = state.publications.filter(publication => publication.kind === "voice"
    && browserSamples.some(sample => sample.direction === "receive" && sample.publicationId === publication.id));
  state.subscriptions.push(...playing.map(publication => publication.id));
  const playback = { playing, renderingBySpeaker: new Map(playing.map(publication => [publication.sessionId, "playing" as const])) };
  const appSamples = metrics.filter(sample => sample.ownerSessionId !== sessionId);
  const appConnected = appSamples.length > 0;
  let appTick = 0;
  const channel = {
    state,
    sessionId,
    self: state.users.find(user => user.id === "self-user") ?? null,
    connection: "connected",
    appConnected,
    profiles,
    screenInputs: new Map(),
    ownedScreens: new Set(state.publications.filter(item => item.kind === "screen" && item.userId === "self-user").map(item => item.id)),
    watchPlayers: new Map(),
    nativePreparation: [],
    loadProfiles: async () => [],
    receiveStage: () => ({ step: "ready" as const, peerId: mode === "app" ? "app" : mode === "site-forwarding" || mode === "sfu-branches" ? "site-service" : "host" }),
    screenPlaybackError: () => undefined,
    pendingVoiceReadmission: () => [],
    roomTopology: async (_roomId: string, publicationId?: string) => ({ ...topology,
      screen: screens.find(screen => screen.publicationId === publicationId) ?? null }),
    connectionMetrics: async (_roomId: string, publicationId?: string) => ({
      unavailable: false,
      samples: browserSamples.filter(sample => !publicationId || sample.publicationId === publicationId),
    }),
    appConnectionMetrics: async (_roomId: string, publicationId?: string) => {
      const tick = appTick++;
      return {
        sessionId: "app",
        bindingId: "binding",
        connections: appSamples.filter(sample => !publicationId || sample.publicationId === publicationId).map(sample => ({
          connectionId: sample.connectionId,
          pairId: sample.pairId,
          peerId: sample.peerId,
          rttMs: 24,
          bweBps: 10_000_000,
          relayed: false,
          streams: [{
            flowId: sample.flowId,
            publicationId: sample.publicationId,
            direction: sample.direction,
            media: sample.media,
            selected: sample.selected,
            sampleTimestampMs: 40_000 + tick * 1_000,
            ageMs: sample.sampleAgeMs ?? 125,
            bytes: 1_000_000 + tick * 900_000,
            codec: sample.metrics.codec ?? sample.metrics.audioCodec,
            rttMs: sample.metrics.rttMs,
            lossFraction: sample.metrics.packetLossPercent === null ? null : sample.metrics.packetLossPercent / 100,
            jitterMs: sample.metrics.jitterMs,
          }],
        })),
      };
    },
  } as unknown as ChannelController;
  const initialSelection = mode === "voice" || mode === "voice-single" ? "voice"
    : mode === "room" || mode === "room-links" ? ""
    : mode === "host-endpoints" ? "screen-self"
    : "screen-host";
  return { channel, roomId, initialSelection, playback };
}

export function ChannelConnectionsPreview() {
  const { lang, t } = useCopy();
  const en = lang === "en";
  const [mode, setMode] = useState<ConnectionPreviewMode>("both");
  const [longNames, setLongNames] = useState(false);
  const modes = [
    { value: "both", label: en ? "Picture and voice" : "画面与语音" },
    { value: "app", label: en ? "App display" : "App 显示" },
    { value: "voice-single", label: en ? "Voice (1 peer)" : "语音（单对端）" },
    { value: "voice", label: en ? "Voice (multi)" : "语音（多人）" },
    { value: "stale", label: en ? "Stale sample" : "过期样本" },
    { value: "room-links", label: en ? "Room peer links" : "房间连接" },
    { value: "room", label: en ? "No peer links" : "尚无连接" },
    { value: "unwatched", label: en ? "Unwatched share" : "尚未观看的分享" },
    { value: "host-endpoints", label: en ? "One owner, App and webpage" : "同一房主的 App 与网页" },
    { value: "multiple-endpoints", label: en ? "Two people, two connections each" : "两人各有两个连接" },
    { value: "site-forwarding", label: en ? "Server forwarding" : "服务器转发" },
    { value: "sfu-branches", label: en ? "Server branches" : "服务器分支" },
  ] as const;
  const preview = useMemo(() => previewController(mode, longNames), [mode, longNames]);
  return <section id="channel-connections-preview" className="cp-section">
    <header className="cp-section-head"><h2>{en ? "Room and media connections" : "房间与媒体连接"}</h2></header>
    <div className="cp-tools" role="group" aria-label={t("host.details")}>
      {modes.map(({ value, label }) => <Chip key={value} selected={mode === value}
        title={label} onClick={() => setMode(value)}>{label}</Chip>)}
      <Chip selected={longNames} title={en ? "Long names" : "长昵称"} onClick={() => setLongNames(value => !value)}>{en ? "Long names" : "长昵称"}</Chip>
    </div>
    <div className="cp-connection-panel">
      {mode === "host-endpoints" || mode === "multiple-endpoints" || mode === "site-forwarding" || mode === "sfu-branches"
        ? <ChannelConnectionReport {...channelConnectionPreview(mode, longNames)} />
        : <ChannelConnections key={`${mode}:${longNames}`} channel={preview.channel} roomId={preview.roomId}
            initialSelection={preview.initialSelection} playback={preview.playback} />}
    </div>
  </section>;
}
