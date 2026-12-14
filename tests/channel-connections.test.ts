import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { act, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChannelConnectionReport, ChannelConnections, WatchConnectionStatus } from "../src/client/channel/components/ChannelConnections";
import { channelConnectionGraph, channelConnectionRows, connectionMemberNames, screenRouteLabel } from "../src/client/channel/components/channel-connection-data";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { collectNativeConnectionMetrics, type NativeMetricSamples } from "../src/client/channel/native-connection-metrics";
import type { NativeConnectionMetrics } from "../src/client/channel/app-link";
import { say, type CopyKey } from "../src/client/ui/copy";
import type { ChannelController } from "../src/client/channel/types";
import { mountReactDOM } from "./fixtures/react-dom";
import { screenAudience } from "../src/client/channel/presentation";

const t = (key: CopyKey) => key;

const floatingPanelControl = vi.hoisted(() => ({
  open: true,
  setOpen: null as ((open: boolean) => void) | null,
}));

vi.mock("../src/client/components/living/FloatingPanel", async () => {
  const { useEffect } = await import("react");
  return { FloatingPanel({ children, onOpenChange }: { children: ReactNode; onOpenChange(open: boolean): void }) {
    floatingPanelControl.setOpen = onOpenChange;
    useEffect(() => onOpenChange(floatingPanelControl.open), [onOpenChange]);
    return children;
  } };
});

describe("current screen route", () => {
  it.each([["app", "app", "connection.pictureDirect"], ["both", "host", "connection.pictureDirect"],
    ["sfu-branches", "site-service", "connection.pictureViaServer"]] as const)("traces %s to this page only", (mode, peer, expected) => {
    const { state, topology, sessionId } = channelConnectionPreview(mode);
    const screen = state.publications.find(item => item.id === "screen-host")!;
    expect(screenRouteLabel(state, topology, sessionId, screen, peer, t)).toBe(expected);
    expect(screenRouteLabel(state, topology, sessionId, screen, "previous-peer", t)).toBeUndefined();
  });

  it("names a proven relay and drops the verdict on a pending, missing or ambiguous upstream", () => {
    const { state, topology, sessionId } = channelConnectionPreview("both");
    const screen = state.publications.find(item => item.id === "screen-host")!;
    const edges = topology.screen!.edges;
    const upstream = { sender: "host", receiver: "friend", proof: "forwardable", selected: true, presentation: false };
    edges.splice(0, edges.length, upstream, { ...upstream, sender: "friend", receiver: "self", proof: "decoded" });
    const label = () => screenRouteLabel(state, topology, sessionId, screen, "friend", say);
    expect(label()).toBe(say("connection.pictureViaMember", { name: "Kiki" }));
    upstream.proof = "pending";
    expect(label()).toBeUndefined();
    upstream.proof = "forwardable";
    edges.push({ ...upstream, sender: "app" });
    expect(label()).toBeUndefined();
    edges.shift();
    expect(label()).toBeUndefined();
  });
});

describe("connection sampling lifetime", () => {
  it("samples visible rooms, scopes metrics to selected business, and retires requests", async () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("room-links");
    const room = state.channel.rooms.find(room => room.id === roomId)!;
    room.available = true;
    room.can = ["read"];
    room.delivery = { bindingId: "binding", hostSessionId: "host" };
    state.voice = ["self", "app"].map(sessionId => ({ sessionId, roomId, joined: true, muted: false, deafened: false }));
    const requests: { signal: AbortSignal; finish(result: typeof topology): void; fail(error: Error): void }[] = [];
    const metrics = vi.fn(async () => ({ samples: [], unavailable: false }));
    const channel = { state, sessionId, screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
      roomTopology: (_room: string, _source: string, signal: AbortSignal) => new Promise<typeof topology>((finish, fail) => requests.push({ signal, finish, fail })),
      connectionMetrics: metrics,
    } as unknown as ChannelController;
    vi.useFakeTimers();
    const { root, container, dispatch } = mountReactDOM();
    const visibility = vi.fn();
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener) => {
      if (type === "visibilitychange") visibility.mockImplementation(listener as () => void);
    });
    const display = (state: DocumentVisibilityState) => act(() => {
      Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
      visibility();
    });
    const render = () => act(() => root.render(createElement(ChannelConnections, { roomId, channel })));
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
      await render();
      expect(requests).toHaveLength(0);
      await display("visible");
      await display("hidden");
      expect(requests[0].signal.aborted).toBe(true);
      await display("visible");
      await act(() => requests[0].finish(topology));
      expect(container.textContent).not.toContain(say("connection.roomLinkLegend"));
      await act(() => requests[1].finish(topology));
      expect(container.textContent).toContain(say("connection.roomLinkLegend"));

      await act(() => vi.advanceTimersByTimeAsync(1000));
      await act(() => requests[2].fail(new Error("room_unavailable")));
      expect(container.textContent).toContain(say("connection.topologyUnavailable"));
      expect(container.textContent).toContain(say("connection.roomLinkLegend"));

      const scope = container.getElementsByTagName("select")[0];
      expect(Array.from(scope.getElementsByTagName("option"), option => option.getAttribute("value"))).toEqual(["", "voice"]);
      await act(() => {
        Object.assign(scope, { value: "voice" });
        dispatch("change", scope);
      });
      expect(container.textContent).toContain(say("connection.voicePresent", { count: "1" }));
      expect(container.textContent).not.toContain(say("connection.roomLinkLegend"));
      expect(requests[2].signal.aborted).toBe(true);
      await act(() => requests[3].finish(topology));
      expect(container.textContent).not.toContain(say("connection.roomLinkLegend"));

      room.available = false;
      await render();
      expect(container.textContent).toContain(say("connection.unavailable"));
      expect(requests[3].signal.aborted).toBe(true);
      expect(metrics).toHaveBeenCalledTimes(4);
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("cleans up sampling on close, ignores inactive channel churn, and reopens with current channel state", async () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("room-links");
    const room = state.channel.rooms.find(room => room.id === roomId)!;
    room.available = true;
    room.can = ["read"];
    room.delivery = { bindingId: "binding", hostSessionId: "host" };
    const firstSignals: AbortSignal[] = [];
    const secondTopology = vi.fn((_room: string, _source: string | undefined, signal: AbortSignal) => {
      firstSignals.push(signal);
      return Promise.resolve(topology);
    });
    const firstChannel = {
      state, sessionId, screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
      roomTopology: (_room: string, _source: string | undefined, signal: AbortSignal) => {
        firstSignals.push(signal);
        return new Promise<typeof topology>(() => {});
      },
      connectionMetrics: vi.fn(async () => ({ samples: [], unavailable: false })),
    } as unknown as ChannelController;
    const secondChannel = {
      ...firstChannel,
      roomTopology: secondTopology,
      connectionMetrics: vi.fn(async () => ({ samples: [], unavailable: false })),
    } as unknown as ChannelController;
    const { root } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    floatingPanelControl.open = true;
    try {
      await act(() => root.render(createElement(ChannelConnections, { roomId, channel: firstChannel })));
      expect(firstSignals).toHaveLength(1);
      expect(firstSignals[0].aborted).toBe(false);

      // Closing retires in-flight sampling cleanly.
      floatingPanelControl.open = false;
      await act(() => floatingPanelControl.setOpen?.(false));
      expect(firstSignals[0].aborted).toBe(true);

      // Updating channel while closed does not start sampling.
      await act(() => root.render(createElement(ChannelConnections, { roomId, channel: secondChannel })));
      expect(secondTopology).not.toHaveBeenCalled();

      // Reopening samples against the latest channel instance.
      floatingPanelControl.open = true;
      await act(() => floatingPanelControl.setOpen?.(true));
      expect(secondTopology).toHaveBeenCalledOnce();
    } finally {
      floatingPanelControl.open = true;
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

describe("channel connection presentation", () => {
  it("distinguishes people sharing a name within each connection view", () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("room-links");
    for (const user of state.users) if (user.id === "self-user" || user.id === "friend-user") user.name = "Ada";
    const names = connectionMemberNames(state.users, ["self-user", "friend-user", "self-user"]);
    expect(names.get("self-user")).toMatch(/^Ada #[A-Z2-9]{4}$/);
    expect(names.get("friend-user")).toMatch(/^Ada #[A-Z2-9]{4}$/);
    expect(names.get("self-user")).not.toBe(names.get("friend-user"));
    expect(connectionMemberNames(state.users, ["self-user", "self-user"]).get("self-user")).toBe("Ada");
    const graph = channelConnectionGraph(state, roomId, sessionId, topology, t);
    for (const id of ["self", "friend"]) {
      const node = graph.nodes.find(node => node.id === id)!;
      expect(node.label).toBe(names.get(node.identity!));
    }
    const html = renderToStaticMarkup(createElement(ChannelConnectionReport, { state, roomId, sessionId, topology, metrics: [] }));
    expect(html.match(/class="c3-route-person"/g)).toHaveLength(4);
  });

  it("draws the actual service as forwarding infrastructure while keeping its operator's real endpoint", () => {
    const fixture = channelConnectionPreview("host-endpoints");
    fixture.topology.transitSession = "app";
    const graph = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(graph.nodes.find(node => node.id === "app")).toMatchObject({ kind: "sfu", label: "connection.siteForwarding" });
    expect(graph.nodes.find(node => node.id === "self")).toMatchObject({ kind: "person", identity: "self-user", you: true });
    const routed = channelConnectionPreview("app");
    routed.topology.transitSession = "app";
    const sample = routed.metrics.find(value => value.peerId === "app" && value.ownerSessionId === routed.sessionId)!;
    expect(sample).toBeDefined();
    routed.topology.screen!.edges.forEach(edge => { edge.presentation = false; });
    const routedGraph = channelConnectionGraph(routed.state, routed.roomId, routed.sessionId, routed.topology, t);
    expect(routedGraph.edges.filter(edge => edge.from === "app" || edge.to === "app").every(edge => edge.route === "sfu")).toBe(true);
    const rows = channelConnectionRows(routed.state, routed.sessionId, routed.topology, [sample], t);
    expect(rows).toHaveLength(1);
    expect(rows[0].route).toBe("sfu");
    const withoutTopology = channelConnectionRows(routed.state, routed.sessionId, null, [sample], t);
    expect(withoutTopology).toHaveLength(1);
    expect(withoutTopology[0].metrics).toEqual(rows[0].metrics);
    expect(withoutTopology[0].route).toBeUndefined();
    expect(renderToStaticMarkup(createElement(ChannelConnectionReport, routed))).toContain("is-sfu");
  });
  it("merges room audience by user without counting publishers, retired identities or relay paths", () => {
    const { state } = channelConnectionPreview("app");
    const publication = state.publications.find(value => value.kind === "screen")!;
    state.users.push({ id: "third-user", name: "Third", version: "a".repeat(64) });
    state.sessions.push({ id: "third", userId: "third-user", online: true, ...PRODUCT_VERSION });
    state.sessions.find(value => value.id === "app")!.online = false;
    publication.audience = [
      { sessionId: "self", state: "failed" }, { sessionId: "app", state: "active" },
      { sessionId: "friend", state: "failed" }, { sessionId: "third", state: "preparing", waitingReason: "capacity" },
      { sessionId: "host", state: "active" }, { sessionId: "retired", state: "active" },
    ];
    expect(screenAudience(state, publication)).toEqual([
      { userId: "self-user", name: "Nori", state: "active" },
      { userId: "friend-user", name: "Kiki", state: "failed" },
      { userId: "third-user", name: "Third", state: "preparing", waitingForCapacity: true },
    ]);
    // Signaling grace leaves an established watch valid; true retirement removes that endpoint.
    state.sessions = state.sessions.filter(value => value.id !== "app");
    publication.audience.push({ sessionId: "self", state: "preparing" });
    expect(screenAudience(state, publication)[0].state).toBe("preparing");
    state.users = state.users.filter(value => value.id !== "friend-user");
    expect(screenAudience(state, publication).map(value => value.userId)).toEqual(["self-user", "third-user"]);
    publication.audience = [];
    const present = { userId: "self-user", name: "Nori", state: "notWatching" };
    expect(screenAudience(state, publication)).toEqual([present]); // Topology alone never creates viewers.
    publication.audience.push({ sessionId: "third", state: "future-readiness" });
    expect(screenAudience(state, publication)).toEqual([{ userId: "third-user", name: "Third", state: "joined" }, present]);
  });

  it("shows only projected, undirected room links and keeps an isolated endpoint visible", () => {
    const fixture = channelConnectionPreview("room-links");
    fixture.state.users.push({ id: "outside-user", name: "Outside", version: "a".repeat(64) });
    fixture.state.sessions.push({ id: "outside", userId: "outside-user", online: true, ...PRODUCT_VERSION });
    fixture.topology.sessionIds.push("unknown");
    const graph = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(graph.rootId).toBeNull();
    expect(graph.nodes.find(node => node.id === "unknown")).toMatchObject({ kind: "endpoint", label: "connection.endpoint" });
    // Nori's webpage works through an App: one participant, whose link is confirmed when either endpoint's is.
    expect(graph.nodes.map(node => node.id)).toEqual(["self", "friend", "guest", "host", "unknown"]);
    expect(graph.edges.map(({ from, to, ready }) => [from, to, ready])).toEqual([
      ["self", "host", true], ["friend", "host", true], ["friend", "self", true],
    ]);
    expect(graph.nodes.filter(node => node.owner).map(node => node.id)).toEqual(["host"]);
    const nori = graph.nodes.filter(node => node.identity === "self-user");
    expect(nori.map(node => [node.id, node.endpointLabel, node.you])).toEqual([["self", undefined, true]]);
    const html = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture));
    expect(html).toContain(say("connection.roomLinkLegend"));
    expect(html.match(/class="lr-person"/g)).toHaveLength(4);
    expect(html.match(/class="lr-route-edge /g)).toHaveLength(3);
    expect(html).not.toContain("is-pending");
    expect(html).not.toContain("Outside");
    expect(html).not.toContain(say("connection.siteForwarding"));
  });

  it("shows no peer paths or media measurements when the room has none", () => {
    const fixture = channelConnectionPreview("room");
    const graph = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(graph.edges).toEqual([]);
    expect(fixture.state.pairs).toEqual([]);
    const html = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture));
    expect(html).not.toContain("is-pending");
    expect(html).not.toContain("lr-connection-summary");
  });

  it("draws a webpage and its App as one participant and keeps their local display among the details", () => {
    const fixture = channelConnectionPreview("app");
    const graph = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(graph.nodes.map(node => node.id)).toEqual(["host", "self", "friend"]);
    const nori = graph.nodes.find(node => node.id === "self")!;
    expect(nori).toMatchObject({ identity: "self-user", label: "Nori", you: true });
    expect(nori.endpointLabel).toBeUndefined();
    expect(fixture.state.channel.rooms[0].participantSessionIds).not.toContain("app");
    expect(graph.edges.map(({ from, to, selected, ready }) => [from, to, selected, ready])).toEqual([
      ["host", "self", true, true], ["self", "friend", false, false],
    ]);
    const rows = channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, fixture.metrics, t);
    expect(rows.filter(row => row.label === "connection.localDisplay")).toHaveLength(2);
    expect(rows.filter(row => row.label === "connection.localDisplay").every(row => row.detailOnly && !row.route)).toBe(true);
    expect(rows.find(row => row.key.startsWith("app/screen-host-receive"))?.detailOnly).toBeUndefined();
    // Network and local playback share the primary picture view, not one observation identity.
    const received = (samples = fixture.metrics) => channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, samples, t)
      .find(row => row.key.startsWith("app/screen-host-receive"))!;
    const network = fixture.metrics.find(sample => sample.ownerSessionId === "app" && sample.direction === "receive")!;
    const display = fixture.metrics.find(sample => sample.ownerSessionId === fixture.sessionId && sample.peerId === "app" && sample.direction === "receive")!;
    Object.assign(network.metrics, { bitrateKbps: 6400, sampleWindowMs: 500, sampleTimestampMs: 40000, rtpStatsId: "native-current" });
    Object.assign(display.metrics, { sampleWindowMs: 1000, sampleTimestampMs: 90000, rtpStatsId: "browser-display", intervalFramesDecoded: 60 });
    expect(received().metrics).toBe(network.metrics);
    expect(received().metrics).toMatchObject({ bitrateKbps: 6400, rttMs: 24, jitterMs: null, intervalPacketsReceived: null, codec: "video/h264",
      resolution: null, framesPerSecond: null, sampleWindowMs: 500, rtpStatsId: "native-current" });
    expect(received().presentation).toMatchObject({ flowId: display.flowId, connectionId: display.connectionId, sampleAgeMs: 25,
      metrics: { resolution: "1920x1080", framesPerSecond: 59.8, intervalDecodeMs: 1.4, videoJitterBufferDelayMs: 12,
        intervalFramesDecoded: 60, sampleWindowMs: 1000, rtpStatsId: "browser-display" } });
    const candidate = { ...network, flowId: "candidate-flow", connectionId: "candidate-connection", peerId: "friend", selected: false,
      metrics: { ...network.metrics, codec: "video/AV1", rtpStatsId: "native-candidate" } };
    const candidateRow = channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, [...fixture.metrics, candidate], t)
      .find(row => row.key.includes("/candidate-flow/"))!;
    expect(candidateRow.presentation).toBeUndefined();
    expect(candidateRow.metrics).toBe(candidate.metrics);
    const binding = fixture.state.pairs.find(pair => pair.id === display.pairId)!.incoming.find(flow => flow.id === display.flowId)!;
    const upstream = binding.inputFlowId;
    binding.inputFlowId = "another-current-upstream";
    expect(received().presentation).toBeUndefined();
    binding.inputFlowId = upstream;
    const absent = received(fixture.metrics.filter(sample => sample.peerId !== "app"));
    expect(absent.presentation).toBeUndefined();
    expect(absent.metrics).toMatchObject({ bitrateKbps: 6400, resolution: null, framesPerSecond: null });
    // What the App sends of this page's own voice is sent, not forwarded.
    const ownVoice = { ...fixture.metrics.find(sample => sample.publicationId === "voice-self")!, ownerSessionId: "app" };
    expect(channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, [ownVoice], t)[0].label).toBe("voice.details.sendTo");
    const reader = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture)).split('</summary><ul>')[1].split("</ul></details>")[0]
      .replace(/<\/?span>/g, "");
    expect(reader).toContain(`<li>Nori · ${say("channel.user.you")} ← Momo · ${say("state.route.p2p")}</li>`);
    expect(reader).toContain(`<li>Kiki ← Nori · ${say("state.route.p2p")} · ${say("host.topology.pending")}</li>`);
    expect(reader).not.toContain("App");
    expect(reader).not.toContain(say("connection.localDisplay"));
  });

  it("crowns the room's creator wherever the room is hosted, never the site owner, and keeps unlinked endpoints apart", () => {
    const fixture = channelConnectionPreview("host-endpoints");
    const graph = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(fixture.state.channel.ownerId).not.toBe(fixture.state.channel.rooms[0].creatorId);
    expect(graph.nodes.map(node => node.id).sort()).toEqual(["friend", "self"]);
    expect(graph.rootId).toBe("self");
    expect(graph.edges.map(({ from, to }) => [from, to])).toEqual([["self", "friend"]]);
    const nori = graph.nodes.find(node => node.id === "self")!;
    expect(nori).toMatchObject({ owner: true, you: true, identity: "self-user", kind: "person" });
    expect(nori.endpointLabel).toBeUndefined();
    // A different participant's picture root never takes the room owner's marker.
    fixture.topology.screen!.sourceSessionId = "friend";
    const otherSource = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(otherSource.rootId).toBe("friend");
    expect(otherSource.nodes.find(node => node.id === "self")?.owner).toBe(true);
    expect(otherSource.nodes.find(node => node.id === "friend")?.owner).toBe(false);
    fixture.topology.screen!.edges.push({ ...fixture.topology.screen!.edges[0], sender: "friend", receiver: "app", presentation: false });
    const reader = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture)).split('</summary><ul>')[1];
    expect(reader.replace(/<\/?span>/g, "")).toContain(`<li>Nori · ${say("channel.user.roomOwner")} · ${say("channel.user.you")} ← Kiki`);
    // Without a picture or a declared helper nothing links the two endpoints: they are one person's two connections.
    fixture.topology.screen = null;
    const unlinked = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(unlinked.nodes.filter(node => node.identity === "self-user").map(node => [node.id, node.label, node.endpointLabel])).toEqual([
      ["app", "Nori", "connection.endpoint"], ["self", "Nori", "connection.endpoint"],
    ]);
    // A room hosted by the Server keeps its owner's crown, read once for the owner's two devices.
    fixture.state.channel.rooms[0].delivery!.hostSessionId = "server";
    const serverHosted = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(serverHosted.nodes.filter(node => node.owner).map(node => node.id)).toEqual(["app", "self"]);
    const owned = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture)).split('</summary><ul>')[1].split("</ul></details>")[0];
    expect(owned).toContain(`<li>Nori · ${say("channel.user.roomOwner")}<ul>`);
    expect(owned.split(say("channel.user.roomOwner"))).toHaveLength(2);
  });

  it("draws every linked pair as one participant and never merges people by name", () => {
    const fixture = channelConnectionPreview("multiple-endpoints");
    const graph = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(graph.nodes.map(node => [node.id, node.label, node.endpointLabel])).toEqual([
      ["host", "Momo", undefined], ["self", "Nori", undefined], ["friend", "Kiki", undefined],
    ]);
    expect(graph.edges.map(({ from, to }) => [from, to])).toEqual([["host", "self"], ["self", "friend"]]);
    const html = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture));
    expect(html.match(/class="lr-person"/g)).toHaveLength(3);
    expect(html.match(/class="lr-person-head lr-person-avatar" href="\/favicon\.png"/g)).toHaveLength(1);
    expect(html.match(/class="lr-route-edge /g)).toHaveLength(2);
    fixture.state.users.find(user => user.id === "friend-user")!.name = "Nori";
    fixture.topology.screen!.edges = fixture.topology.screen!.edges.map(edge => ({ ...edge, presentation: false }));
    const unlinked = channelConnectionGraph(fixture.state, fixture.roomId, fixture.sessionId, fixture.topology, t);
    expect(unlinked.nodes).toHaveLength(5);
    expect(new Set(unlinked.nodes.map(node => node.label)).size).toBe(3); // Equal names do not merge people.
  });

  it("scopes an unwatched picture's empty path to that share while room voice remains active", () => {
    const fixture = channelConnectionPreview("unwatched");
    expect(fixture.topology.pairs.length).toBeGreaterThan(0);
    expect(fixture.topology.screen?.edges).toEqual([]);
    const html = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture));
    expect(html).toContain(say("connection.noScreenPath"));
    expect(html).not.toContain(say("connection.noRoomLinks"));
    expect(html).not.toContain(say("host.topology.idle"));
    expect(html).toContain('data-media="audio" data-direction="receive"');
  });

  it("keeps unclassified picture samples out of network totals when topology is unavailable", () => {
    const fixture = channelConnectionPreview("app");
    const rows = channelConnectionRows(fixture.state, fixture.sessionId, null, fixture.metrics, t);
    expect(rows.filter(row => row.media === "video")).toHaveLength(4);
    expect(rows.filter(row => row.media === "video").every(row => row.detailOnly)).toBe(true);
    expect(rows.filter(row => row.media === "audio").every(row => !row.detailOnly)).toBe(true);
    expect(channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, fixture.metrics, t)
      .some(row => row.media === "video" && !row.detailOnly)).toBe(true);
  });

  it("uses the shared four groups for picture and voice in both directions", () => {
    const fixture = channelConnectionPreview("both");
    const html = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture));
    expect(html.match(/class="lr-media-detail lr-connection-summary"/g)).toHaveLength(4);
    expect(html).toContain('data-media="video" data-direction="send"');
    expect(html).toContain('data-media="video" data-direction="receive"');
    expect(html).toContain('data-media="audio" data-direction="send"');
    expect(html).toContain('data-media="audio" data-direction="receive"');
    fixture.state.publications = fixture.state.publications.filter(publication => publication.kind === "voice");
    expect(channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, fixture.metrics, t)).toHaveLength(3);
  });

  it("retires Browser rows as soon as their current flow is no longer selected", () => {
    const fixture = channelConnectionPreview("both");
    fixture.state.pairs.forEach(pair => pair.incoming.forEach(flow => { flow.selected = false; }));
    const rows = channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, fixture.metrics, t);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.direction === "send")).toBe(true);
  });

  it("preserves the connection estimate when source audio is sampled before video", () => {
    const fixture = channelConnectionPreview("app");
    const sample = fixture.metrics.find(item => item.ownerSessionId === "app")!;
    const audio = { ...sample, direction: "send" as const, media: "audio" as const,
      metrics: { ...sample.metrics, availableOutgoingKbps: 16, audioBitrateKbps: 8 } };
    const [row] = channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, [audio], t);
    expect(row.metrics).toMatchObject({ availableOutgoingKbps: 16, audioBitrateKbps: 8,
      bitrateKbps: null, resolution: null, framesPerSecond: null });
  });

  it("keeps Native source sound with the picture, once across RIDs, and excludes pending flows from totals", () => {
    const fixture = channelConnectionPreview("app");
    const video = fixture.metrics.find(sample => sample.ownerSessionId === "app" && sample.direction === "receive")!;
    const samples = [video, { ...video, metrics: { ...video.metrics, rtpStatsId: "other-rid" } },
      { ...video, media: "audio" as const, metrics: { ...video.metrics, rtpStatsId: "source-sound", audioBitrateKbps: 128, audioCodec: "audio/opus" } },
      { ...video, flowId: "pending", selected: false }];
    const rows = channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, samples, t);
    expect(rows).toHaveLength(3);
    expect(rows.every(row => row.media === "video")).toBe(true);
    expect(rows.filter(row => row.metrics?.audioBitrateKbps === 128)).toHaveLength(1);
    expect(rows.find(row => row.key.includes("/pending/"))).toMatchObject({ detailOnly: true });
  });

  it("uses the SDK clock, preserves repeated samples and resets after physical connection replacement or retirement", () => {
    const previous: NativeMetricSamples = new Map();
    const report: NativeConnectionMetrics = { sessionId: "app", bindingId: "binding", connections: [{
      pairId: "pair", connectionId: "physical-1", peerId: "host", sampleTimestampMs: 1000, ageMs: 4,
      rttMs: 25, bweBps: 800_000, streams: [{ flowId: "flow", publicationId: "screen-host", selected: true,
        direction: "receive", media: "video", outputId: null, mid: "video", rid: "h", codec: "video/h264",
        sampleTimestampMs: 1000, ageMs: 4, bytes: 10_000, packets: 10, rttMs: null, lossFraction: .03, jitterMs: 2 }] }] };
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics.bitrateKbps).toBeNull();
    const stream = report.connections[0]!.streams[0]!;
    stream.sampleTimestampMs = 2000; stream.bytes = 60_000;
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics).toMatchObject({
      sampleWindowMs: 1000, bitrateKbps: 400, rttMs: 25, packetLossPercent: 3,
      availableOutgoingKbps: 800, framesPerSecond: null, resolution: null,
    });
    stream.ageMs = 500;
    expect(collectNativeConnectionMetrics(report, previous)[0]).toMatchObject({ sampleAgeMs: 500, metrics: { bitrateKbps: 400 } });
    stream.codec = "video/VP8";
    stream.sampleTimestampMs = 3000; stream.bytes = 90_000;
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics).toMatchObject({ sampleWindowMs: null, bitrateKbps: null });
    stream.sampleTimestampMs = 4000; stream.bytes = 100_000;
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics.bitrateKbps).toBe(80);
    stream.sampleTimestampMs = 5000; stream.bytes = 100;
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics).toMatchObject({ sampleWindowMs: null, bitrateKbps: null });
    stream.sampleTimestampMs = 6000; stream.bytes = 1100;
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics.bitrateKbps).toBe(8);
    report.connections[0]!.connectionId = "physical-2";
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics.bitrateKbps).toBeNull();
    expect(previous.size).toBe(1);
    report.connections = [];
    expect(collectNativeConnectionMetrics(report, previous)).toEqual([]);
    expect(previous.size).toBe(0);
  });

  it("keeps Native output size and admission cadence on the measured output", () => {
    const history: NativeMetricSamples = new Map();
    const stream: NativeConnectionMetrics["connections"][number]["streams"][number] = {
      publicationId: "screen", flowId: "flow", selected: true, direction: "send", media: "video",
      outputId: "first", mid: "picture", rid: "h", codec: "video/H264", sampleTimestampMs: 1000,
      bytes: 10, packets: 1, rttMs: null, jitterMs: null, lossFraction: null, ageMs: 2,
      videoOutput: { frames: 100, dimensions: [1920, 1080] },
    };
    const report = { sessionId: "app", bindingId: "bind", connections: [{ connectionId: "physical",
      pairId: "pair", peerId: "viewer", sampleTimestampMs: 1000, ageMs: 2, rttMs: null,
      bweBps: 16_000, streams: [stream] }] };
    const read = () => collectNativeConnectionMetrics(report, history)[0]!.metrics;
    expect(read()).toMatchObject({ resolution: "1920x1080", framesPerSecond: null });
    stream.sampleTimestampMs += 1000;
    stream.videoOutput = { frames: 124, dimensions: [640, 360] };
    expect(read()).toMatchObject({ resolution: "640x360", framesPerSecond: 24 });
    expect(read().framesPerSecond).toBe(24);
    stream.sampleTimestampMs += 1000;
    expect(read().framesPerSecond).toBe(0);
    stream.outputId = "replacement";
    stream.videoOutput = { frames: 1, dimensions: null };
    expect(read()).toMatchObject({ resolution: null, framesPerSecond: null });
  });

  it("starts a fresh egress baseline when the same flow reuses its MID with a new output", () => {
    const previous: NativeMetricSamples = new Map();
    const report: NativeConnectionMetrics = { sessionId: "app", bindingId: "binding", connections: [{
      pairId: "pair", connectionId: "physical", peerId: "host", sampleTimestampMs: 1000, ageMs: 4,
      rttMs: null, bweBps: null, streams: [{ flowId: "flow", publicationId: "screen-host", selected: true,
        direction: "send", media: "audio", outputId: "first-output", mid: "sound", rid: null, codec: "audio/opus",
        sampleTimestampMs: 1000, ageMs: 4, bytes: 1000, packets: 10, rttMs: null, lossFraction: null, jitterMs: null }] }] };
    const stream = report.connections[0]!.streams[0]!;
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics.bitrateKbps).toBeNull();
    stream.outputId = "next-output";
    stream.sampleTimestampMs = 2000; stream.bytes = 2000;
    // The retired interval need not coincide with a UI poll; larger new counters still reset.
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics).toMatchObject({
      sampleWindowMs: null, bitrateKbps: null, packetLossPercent: null, availableOutgoingKbps: null,
    });
    stream.sampleTimestampMs = 3000; stream.bytes = 3000;
    expect(collectNativeConnectionMetrics(report, previous)[0]!.metrics.bitrateKbps).toBe(8);
    expect(previous.size).toBe(1);
  });
});

describe("Watch connection scope", () => {
  it.each([
    { origin: true, recipients: ["friend"], expected: ["to"] },
    { origin: false, recipients: ["friend"], expected: ["from", "to"] },
    { origin: true, recipients: [], expected: [] },
  ])("separates local playback from the assigned forwarding path ($origin, $recipients)", ({ origin, recipients, expected }) => {
    const { state, roomId, sessionId } = channelConnectionPreview("room");
    const source = { sessionId: origin ? sessionId : "host", resourceId: "resource", format: "file" as const };
    const watch = { id: "watch", roomId, userId: origin ? "self-user" : "host-user", sessionId: source.sessionId,
      source: { kind: "media" as const, url: "https://example.test/video.mp4" }, byteSource: source, viewers: [],
      playback: { timeline: "media" as const, position: 0, paused: false, rate: 1, anchorTime: 0 } };
    state.watchBytes = [{ roomId, activityId: watch.id, source, upstream: origin ? null : "host", downstream: recipients, receiving: false }];
    state.watchSubscriptions = origin ? [{ id: watch.id, mode: "direct" }] : [];
    const html = renderToStaticMarkup(createElement(WatchConnectionStatus,
      { channel: { state, sessionId, watchPlayers: new Map() }, watch }));
    if (origin) expect(html).toContain(say("connection.watchDirect"));
    else expect(html).not.toContain(say("connection.watchRoomPath"));
    expect(html.includes(say("connection.watchAssignedRoute"))).toBe(expected.length > 0);
    expect(html.includes(say("voice.details.receiveFrom", { name: "Momo" }))).toBe(expected.includes("from"));
    expect(html.includes(say("voice.details.sendTo", { name: "Kiki" }))).toBe(expected.includes("to"));
  });
});
