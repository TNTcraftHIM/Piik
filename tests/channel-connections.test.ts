import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChannelConnectionReport, ChannelConnections, WatchConnectionStatus } from "../src/client/channel/components/ChannelConnections";
import { ChannelStage } from "../src/client/channel/components/ChannelStage";
import { channelConnectionGraph, channelConnectionRows, connectionMemberNames, isFreshRemoteReceiveRow, screenRoute, voiceRouteLabel } from "../src/client/channel/components/channel-connection-data";
import { connectionMetricSamples } from "../src/client/components/living/ConnectionDetails";
import { summarizeConnectionMetrics } from "../src/client/components/connection-details";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { collectNativeConnectionMetrics, type NativeMetricSamples } from "../src/client/channel/native-connection-metrics";
import { nativeConnectionMetricsSchema, type NativeConnectionMetrics } from "../src/client/channel/app-link";
import { say, setCopy, type CopyKey } from "../src/client/ui/copy";
import type { ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { mountReactDOM } from "./fixtures/react-dom";
import { roomPeople, roomSessionViewing, screenAudience, screenDeliveryStatus } from "../src/client/channel/presentation";

const t = (key: CopyKey) => key;
type Mounted = Pick<ReturnType<typeof mountReactDOM>, "container" | "dispatch">;
const openTab = ({ container, dispatch }: Mounted, tab: "mine" | "room") => act(() => dispatch("click",
  Array.from(container.getElementsByTagName("button")).find(button => button.textContent === say(`connection.tab.${tab}`))!));

describe("current screen route", () => {
  it.each([["app", "app", "direct", "connection.pictureDirect"], ["both", "host", "direct", "connection.pictureDirect"],
    ["sfu-branches", "site-service", "server", "connection.pictureViaServer"]] as const)("traces %s to this page only", (mode, peer, kind, label) => {
    const { state, topology, sessionId, metrics } = channelConnectionPreview(mode);
    const screen = state.publications.find(item => item.id === "screen-host")!;
    expect(screenRoute(state, topology, sessionId, screen, peer, t, metrics)).toEqual({ kind, label });
    expect(screenRoute(state, topology, sessionId, screen, "previous-peer", t, metrics)).toBeUndefined();
  });

  it("names a proven relay and drops the verdict on a pending, missing or ambiguous upstream", () => {
    const { state, topology, sessionId } = channelConnectionPreview("both");
    const screen = state.publications.find(item => item.id === "screen-host")!;
    const edges = topology.screen!.edges;
    const upstream = { sender: "host", receiver: "friend", proof: "forwardable", selected: true, presentation: false };
    edges.splice(0, edges.length, upstream, { ...upstream, sender: "friend", receiver: "self", proof: "decoded" });
    const label = () => screenRoute(state, topology, sessionId, screen, "friend", say, [])?.label;
    expect(label()).toBe(say("connection.pictureViaMember", { name: "Kiki" }));
    upstream.proof = "pending";
    expect(label()).toBeUndefined();
    upstream.proof = "forwardable";
    edges.push({ ...upstream, sender: "app" });
    expect(label()).toBeUndefined();
    edges.shift();
    expect(label()).toBeUndefined();
  });

  it("names whoever hands the picture to this page, whatever carried it before", () => {
    const { state, topology, sessionId } = channelConnectionPreview("both");
    const screen = state.publications.find(item => item.id === "screen-host")!;
    topology.transitSession = "site-service";
    const through = (...path: string[]) => {
      topology.screen!.edges = path.slice(1).map((receiver, index) =>
        ({ sender: path[index], receiver, proof: "forwardable", selected: true, presentation: false }));
      return screenRoute(state, topology, sessionId, screen, path.at(-2)!, say, []);
    };
    expect(through("host", "site-service", "friend", sessionId)).toEqual({ kind: "member", label: say("connection.pictureViaMember", { name: "Kiki" }) });
    expect(through("host", "friend", "site-service", sessionId)).toEqual({ kind: "server", label: say("connection.pictureViaServer") });
  });

  it("calls a path direct only where it is known to pass no TURN server", () => {
    const { state, topology, sessionId, metrics } = channelConnectionPreview("both");
    const screen = state.publications.find(item => item.id === "screen-host")!;
    const samples = metrics.filter(sample => sample.publicationId === screen.id && sample.ownerSessionId === sessionId);
    const label = (relayed: boolean | null) => screenRoute(state, topology, sessionId, screen, "host", say,
      samples.map(sample => ({ ...sample, metrics: { ...sample.metrics, relayed } })))?.label;
    expect(label(false)).toBe(say("connection.pictureDirect", { name: "Momo" }));
    for (const relayed of [null, true]) expect(label(relayed)).toBe(say("voice.details.receiveFrom", { name: "Momo" }));
  });

  it("judges a picture shown through the App by the App's own path, not by the hop between the two", () => {
    const { state, topology, sessionId, metrics } = channelConnectionPreview("app");
    const screen = state.publications.find(item => item.id === "screen-host")!;
    const [page, app] = [sessionId, "app"].map(owner => metrics.find(sample => sample.ownerSessionId === owner
      && sample.publicationId === screen.id && sample.direction === "receive")!);
    const label = (relayed?: boolean) => {
      const [measured] = collectNativeConnectionMetrics(nativeConnectionMetricsSchema.parse({ sessionId: crypto.randomUUID(), bindingId: crypto.randomUUID(),
        connections: [{ pairId: crypto.randomUUID(), connectionId: crypto.randomUUID(), peerId: crypto.randomUUID(),
          sampleTimestampMs: 1, ageMs: 1, rttMs: 1, bweBps: null, relayed,
          streams: [{ flowId: crypto.randomUUID(), publicationId: crypto.randomUUID(), direction: "receive", media: "video", selected: true,
            outputId: null, mid: "0", rid: null, codec: null, sampleTimestampMs: 1, ageMs: 1, bytes: 1, packets: 1, rttMs: 1, lossFraction: 0, jitterMs: 0 }] }] }), new Map());
      return screenRoute(state, topology, sessionId, screen, "app", say, [page!, { ...app!, metrics: measured!.metrics }])?.label;
    };
    expect(label(false)).toBe(say("connection.pictureDirect", { name: "Momo" }));
    // An App without evidence, or from before it reported any, leaves the way open.
    for (const relayed of [undefined, true]) expect(label(relayed)).toBe(say("voice.details.receiveFrom", { name: "Momo" }));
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
    const visibility = new Set<() => void>();
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener) => {
      if (type === "visibilitychange") visibility.add(listener as () => void);
    });
    vi.spyOn(document, "removeEventListener").mockImplementation((_type, listener) => { visibility.delete(listener as () => void); });
    const display = (state: DocumentVisibilityState) => act(() => {
      Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
      visibility.forEach(changed => changed());
    });
    const render = () => act(() => root.render(createElement(ChannelConnections, { roomId, channel, initialSelection: "" })));
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
      await render();
      expect(requests).toHaveLength(0);
      await display("visible");
      await display("hidden");
      expect(requests[0].signal.aborted).toBe(true);
      await display("visible");
      await act(() => requests[0].finish(topology));
      expect(container.textContent).not.toContain("实线");
      expect(Array.from(container.getElementsByTagName("path")).filter(el => el.getAttribute("class")?.includes("lr-route-edge"))).toHaveLength(0);
      await act(() => requests[1].finish(topology));
      expect(container.textContent).not.toContain("实线");
      expect(Array.from(container.getElementsByTagName("path")).filter(el => el.getAttribute("class")?.includes("lr-route-edge")).length).toBeGreaterThan(0);

      await act(() => vi.advanceTimersByTimeAsync(1000));
      await act(() => requests[2].fail(new Error("room_unavailable")));
      expect(container.textContent).toContain(say("connection.topologyUnavailable"));
      expect(Array.from(container.getElementsByTagName("path")).filter(el => el.getAttribute("class")?.includes("lr-route-edge")).length).toBeGreaterThan(0);

      const scope = container.getElementsByTagName("select")[0];
      expect(Array.from(scope.getElementsByTagName("option"), option => option.getAttribute("value"))).toEqual(["", "voice"]);
      await act(() => {
        Object.assign(scope, { value: "voice" });
        dispatch("change", scope);
      });
      expect(container.textContent).toContain(say("connection.voicePresent", { count: "1" }));
      expect(Array.from(container.getElementsByTagName("path")).filter(el => el.getAttribute("class")?.includes("lr-route-edge"))).toHaveLength(0);
      expect(requests[2].signal.aborted).toBe(true);
      await act(() => requests[3].finish(topology));
      expect(Array.from(container.getElementsByTagName("path")).filter(el => el.getAttribute("class")?.includes("lr-route-edge"))).toHaveLength(0);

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

  it("cleans up sampling on close, and reopens with current channel state", async () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("room-links");
    const room = state.channel.rooms.find(room => room.id === roomId)!;
    room.available = true;
    room.can = ["read"];
    room.delivery = { bindingId: "binding", hostSessionId: "host" };
    const signals: AbortSignal[] = [];
    const secondTopology = vi.fn((_room: string, _source: string | undefined, signal: AbortSignal) => {
      signals.push(signal);
      return Promise.resolve(topology);
    });
    const firstChannel = {
      state, sessionId, screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
      roomTopology: (_room: string, _source: string | undefined, signal: AbortSignal) => {
        signals.push(signal);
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
    const render = (channel: ChannelController, id = roomId) =>
      act(() => root.render(createElement(ChannelConnections, { roomId: id, channel, initialSelection: "" })));
    try {
      await render(firstChannel);
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(false);

      await act(() => root.render(null));
      expect(signals[0].aborted).toBe(true);

      await render(secondChannel);
      expect(secondTopology).toHaveBeenCalledOnce();
      expect(secondChannel.connectionMetrics).toHaveBeenCalledOnce();

      state.channel.rooms.push({ ...room, id: "next" });
      await render(secondChannel, "next");
      expect(signals[1].aborted).toBe(true);
      expect(secondTopology).toHaveBeenLastCalledWith("next", undefined, signals[2]);
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("scopes sampling to the activity or the room it opens for", async () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("both");
    const room = state.channel.rooms.find(room => room.id === roomId)!;
    room.available = true;
    room.can = ["read"];
    room.delivery = { bindingId: "binding", hostSessionId: "host" };
    const roomTopology = vi.fn(async () => topology);
    const channel = {
      state, sessionId, screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
      roomTopology,
      connectionMetrics: vi.fn(async () => ({ samples: [], unavailable: false })),
    } as unknown as ChannelController;
    const { root, container } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    try {
      // The page gives each opening its own key.
      await act(() => root.render(createElement(ChannelConnections, {
        key: "screen", roomId, channel, initialSelection: "screen-host",
      })));
      expect(roomTopology).toHaveBeenCalledWith(roomId, "screen-host", expect.any(AbortSignal));
      await act(() => root.render(createElement(ChannelConnections, {
        key: "voice", roomId, channel, initialSelection: "voice",
      })));
      expect(container.textContent).toContain(say("connection.voicePresent", { count: "3" }));

      roomTopology.mockClear();
      await act(() => root.render(createElement(ChannelConnections, {
        key: "room", roomId, channel, initialSelection: "",
      })));
      const select = container.getElementsByTagName("select")[0]!;
      expect(select).toBeDefined();
      const options = Array.from(select.getElementsByTagName("option")).map(option => option.getAttribute("value"));
      expect(options).toContain("");
      expect(options).toContain("screen-host");
      expect(roomTopology).toHaveBeenCalledWith(roomId, undefined, expect.any(AbortSignal));
      expect(roomTopology).not.toHaveBeenCalledWith(roomId, "screen-host", expect.any(AbortSignal));
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(["first", "second"] as const)("keeps the surviving same-title picture when the %s one stops", async stopped => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("both");
    const source = state.publications.find(item => item.id === "screen-host")!;
    if (source.kind !== "screen") throw new Error("missing screen");
    const first = { ...source, id: "screen-1", title: "Desk" };
    const second = { ...source, id: "screen-2", title: "Desk" };
    state.publications = [first, second];
    state.subscriptions = [first.id, second.id];
    const roomTopology = vi.fn(async (_room: string, publicationId?: string) =>
      ({ ...topology, screen: { ...topology.screen!, publicationId: publicationId! } }));
    const connectionMetrics = vi.fn(async () => ({ samples: [], unavailable: false }));
    const { root, container, dispatch } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const render = () => act(() => root.render(createElement(ChannelConnections, {
      roomId, initialSelection: first.id,
      channel: { state, sessionId, connection: "connected", screenInputs: new Map(), ownedScreens: new Set(),
        watchPlayers: new Map(), roomTopology, connectionMetrics } as unknown as ChannelController,
    })));
    try {
      await render();
      const scope = container.getElementsByTagName("select")[0];
      const options = Array.from(scope.getElementsByTagName("option")).slice(0, 2);
      expect(options[0].textContent).not.toBe(options[1].textContent);
      await act(() => { Object.assign(scope, { value: second.id }); dispatch("change", scope); });
      expect(roomTopology).toHaveBeenLastCalledWith(roomId, second.id, expect.any(AbortSignal));
      const survivor = stopped === "first" ? second : first;
      state.publications = [survivor];
      state.subscriptions = [survivor.id];
      await render();
      expect(roomTopology).toHaveBeenLastCalledWith(roomId, survivor.id, expect.any(AbortSignal));
      // A second picture is already there when the new writer readmits the survivor under a later id.
      const room = state.channel.rooms.find(item => item.id === roomId)!;
      Object.assign(room, { returning: true, available: false, delivery: undefined });
      await render();
      const newcomer = { ...source, id: "screen-3", title: "Desk" };
      const resumed = { ...survivor, id: "screen-4", predecessor: { kind: "screen" as const, id: survivor.id } };
      Object.assign(room, { available: true, returning: undefined, delivery: { bindingId: "next", hostSessionId: "host" } });
      state.publications = [newcomer, resumed];
      state.subscriptions = [newcomer.id, resumed.id];
      await render();
      expect(roomTopology).toHaveBeenLastCalledWith(roomId, resumed.id, expect.any(AbortSignal));
      expect(connectionMetrics).toHaveBeenLastCalledWith(roomId, resumed.id, expect.any(AbortSignal));
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it.each(["successor", "close", "channel", "permission", "tabs"])("holds only the same request during a writer change: %s", async change => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("both");
    const room: ChannelRoom = state.channel.rooms.find(room => room.id === roomId)!;
    const screen = state.publications.find(item => item.id === "screen-host")!;
    // Another watched picture, which the panel would fall back to.
    state.publications.unshift({ ...screen, id: "screen-other" });
    state.subscriptions = ["screen-other", screen.id];
    const roomTopology = vi.fn(async (_room: string, publicationId?: string) => {
      if (!room.available) throw new Error("room_unavailable");
      return { ...topology, bindingId: room.delivery!.bindingId, screen: { ...topology.screen!, publicationId: publicationId! } };
    });
    const mounted = mountReactDOM(), { root, container } = mounted;
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const render = () => act(() => root.render(createElement(ChannelConnections, {
      roomId, initialSelection: screen.id,
      channel: { state, sessionId, connection: "connected", screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
        receiveStage: () => room.available ? { step: "ready", peerId: "host", flowId: room.delivery!.bindingId } : undefined,
        roomTopology, connectionMetrics: async () => ({ samples: [], unavailable: false }),
      } as unknown as ChannelController,
    })));
    try {
      await render();
      const said = container.textContent;
      expect(said).toContain(say("connection.status.connected"));

      Object.assign(room, { returning: true, available: false, delivery: undefined });
      state.publications = state.publications.map(share => ({ ...share, returning: true }));
      await render();
      expect(container.textContent).toBe(said);

      if (change !== "successor") {
        if (change === "close") await act(() => root.render(null));
        if (change === "channel") Object.assign(state.channel, { id: "another-channel" });
        if (change === "permission") Object.assign(room, { can: [] });
        if (change === "tabs") {
          await openTab(mounted, "room");
          await openTab(mounted, "mine");
        }
        await render();
        expect(container.textContent).toContain(say("connection.unavailable"));
        expect(container.textContent).not.toContain(say("connection.status.connected"));
        return;
      }

      const next = { ...screen, id: "screen-next", predecessor: { kind: "screen" as const, id: screen.id } };
      Object.assign(room, { available: true, delivery: { bindingId: "next", hostSessionId: "host" } });
      state.publications = state.publications.map(share => share.id === screen.id ? next : share);
      state.subscriptions = ["screen-other", next.id];
      await render();
      expect(container.textContent).toBe(said);
      // What the person asks for meanwhile is shown as it is.
      await openTab(mounted, "room");
      expect(container.textContent).not.toBe(said);
      await openTab(mounted, "mine");

      room.returning = undefined;
      await render();
      expect(container.textContent).toBe(said);
      expect(roomTopology).toHaveBeenLastCalledWith(roomId, next.id, expect.any(AbortSignal));

      // A loss that lasts is said.
      Object.assign(room, { available: false, delivery: undefined });
      await render();
      expect(container.textContent).toContain(say("connection.unavailable"));
    } finally {
      await act(() => root.unmount());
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
    routed.state.pairs.forEach(pair => pair.incoming.forEach(flow => { flow.presentation = false; }));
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
  it("uses explicit codec failures per endpoint and keeps a person's working screen ahead of their failed one", () => {
    const { state } = channelConnectionPreview("app");
    const screen = state.publications.find(value => value.kind === "screen")!;
    for (const [reason, codec] of [["av1", "AV1"], ["hevc", "HEVC"], ["h264", "H.264"], ["vp8", "VP8"]]) {
      screen.audience = [{ sessionId: "self", state: "failed", waitingReason: "codec_unsupported_" + reason }];
      expect(screenDeliveryStatus(screen, "self")).toEqual({ deliveryFailed: true, unsupportedCodec: codec });
      expect(screenAudience(state, screen)[0]).toMatchObject({ state: "failed", unsupportedCodec: codec });
      screen.audience.unshift({ sessionId: "app", state: "failed", waitingReason: "video_unavailable" });
      expect(screenAudience(state, screen)[0].unsupportedCodec).toBe(codec);
      screen.audience[0].state = "active";
      expect(screenDeliveryStatus(screen, "app").unsupportedCodec).toBeUndefined();
      expect(screenAudience(state, screen)[0]).toEqual({ userId: "self-user", name: "Nori", state: "active" });
    }
    for (const waitingReason of [undefined, "timeout", "codec_unsupported_future"]) {
      screen.audience = [{ sessionId: "self", state: "failed", waitingReason }];
      expect(screenDeliveryStatus(screen, "self")).toEqual({ deliveryFailed: true });
      expect(screenAudience(state, screen)[0].unsupportedCodec).toBeUndefined();
    }
    screen.audience = [{ sessionId: "self", state: "preparing", waitingReason: "codec_unsupported_av1" }];
    expect(screenDeliveryStatus(screen, "self")).toEqual({ deliveryFailed: false });
    expect(screenAudience(state, screen)[0].unsupportedCodec).toBeUndefined();
  });
  it("names a locked format only when this Browser says it cannot receive it", () => {
    const { state } = channelConnectionPreview("app");
    const screen = state.publications.find(value => value.kind === "screen")!;
    const named = (strictCodec: "av1" | "h265" | "h264" | "vp8" | undefined, formats: string[], waitingReason = "video_unavailable") => {
      vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: formats.map(name => ({ mimeType: "video/" + name, clockRate: 90000 })) }) });
      screen.videoSettings = { ...screen.videoSettings!, strictCodec };
      screen.audience = [{ sessionId: "self", state: "failed", waitingReason }];
      return screenDeliveryStatus(screen, "self").unsupportedCodec;
    };
    try {
      expect(named("av1", ["VP8", "H264"])).toBe("AV1");
      expect(named("h265", ["VP8", "AV1"])).toBe("HEVC");
      expect(named("h264", ["VP8", "H264"])).toBeUndefined();
      expect(named("vp8", ["H264"])).toBe("VP8");
      expect(named("av1", ["rtx", "red"])).toBeUndefined();
      expect(named("av1", ["VP8", "AV1"])).toBeUndefined();
      expect(named("av1", [])).toBeUndefined();
      expect(named(undefined, ["VP8"])).toBeUndefined();
      expect(named("av1", ["VP8"], "timeout")).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });
  it("uses the selected picture on this endpoint while the room still reports the previous delivery", () => {
    const { state, sessionId, roomId } = channelConnectionPreview("app");
    const screen = state.publications.find(value => value.kind === "screen")!;
    state.subscriptions = [screen.id];
    const old = { sessionId, state: "failed" };
    const other = { sessionId: "friend", state: "failed" };
    screen.audience = [old, other];
    const stage = vi.fn<ChannelController["receiveStage"]>(() => ({ step: "connecting" }));
    const error = vi.fn<ChannelController["screenPlaybackError"]>(() => undefined);
    const local = { sessionId, watchPlayers: new Map(), receiveStage: stage, screenPlaybackError: error, ownedScreens: new Set<string>() };
    const here = () => roomSessionViewing([screen], [], state.subscriptions, local);
    const people = () => roomPeople(state, roomId, undefined, local);
    const audience = () => screenAudience(state, screen, undefined, undefined, local);
    const all = () => [here(), audience().find(person => person.userId === "self-user")?.state,
      people().find(person => person.userId === "self-user")?.viewing];
    expect(all()).toEqual(["preparing", "preparing", "preparing"]);
    stage.mockReturnValue({ step: "ready", flowId: "current" });
    expect(all()).toEqual(["active", "active", "active"]);
    expect(people().find(person => person.userId === "self-user")?.failedPictures).toBeUndefined();
    expect(people().find(person => person.userId === "friend-user")?.failedPictures).toHaveLength(1);
    expect(audience().find(person => person.userId === "friend-user")?.state).toBe("failed");
    expect(screen.audience).toEqual([{ sessionId, state: "failed" }, other]);
    expect(screenDeliveryStatus(screen, sessionId).deliveryFailed).toBe(true);
    for (const waitingReason of ["codec_unsupported_av1", "video_unavailable", "future_failure"]) {
      screen.audience = [{ ...old, waitingReason }];
      expect(all()).toEqual(["failed", "failed", "failed"]);
    }
    screen.audience = [old];
    error.mockReturnValue(3);
    expect(all()).toEqual(["failed", "failed", "failed"]);
    error.mockReturnValue(undefined);
    stage.mockReturnValue({ step: "ready", interrupted: true });
    expect(all()).not.toContain("active");
    stage.mockReturnValue({ step: "ready" });
    local.ownedScreens.add(screen.id);
    expect(here()).toBe("failed");
    local.ownedScreens.clear();
    screen.paused = true;
    expect(here()).toBe("failed");
    screen.paused = false;
    expect(roomSessionViewing([{ ...screen, returning: true }], [], state.subscriptions, local)).toBe("failed");
    screen.audience = [{ sessionId: "app", state: "failed" }];
    expect(all()).toEqual([undefined, "failed", "failed"]);
    screen.audience = [{ sessionId, state: "preparing" }];
    expect(all()).toEqual(["active", "active", "active"]);
    state.subscriptions = [];
    expect(all()).toEqual([undefined, "preparing", "preparing"]);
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
    expect(html).not.toContain("实线");
    expect(html).not.toContain("Solid: connected");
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
    setCopy({ lang: "zh" });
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
    // An encoding's own dimensions do not identify the picture the page displayed.
    const second = { ...network, metrics: { ...network.metrics, bitrateKbps: 400, rtpStatsId: "native-other-layer",
      resolution: "640x360", framesPerSecond: 15 } };
    for (const samples of [[network, second, display], [second, network, display]]) {
      const layers = channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology, samples, t);
      const primary = layers.filter(row => !row.detailOnly);
      expect(primary).toHaveLength(2);
      expect(primary.every(row => !row.presentation)).toBe(true);
      expect(summarizeConnectionMetrics(connectionMetricSamples(primary), "receive")).toMatchObject({
        bitrateKbps: 6800, resolution: ["1920x1080", "1920x1080"], pictureCount: 1, resolutionCount: 1, fpsCount: 1,
      });
      expect(layers.find(row => row.localDisplay)?.metrics).toBe(display.metrics);
    }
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
    const reader = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture)).split('<ul class="visually-hidden">')[1].split("</ul></div>")[0]
      .replace(/<\/?span>/g, "");
    expect(reader).toContain("<li>Nori（你） 直接从 Momo 接收画面。</li>");
    expect(reader).toContain("<li>Kiki 正在直连 Nori 以接收画面。</li>");
    expect(reader).not.toContain("App");
    expect(reader).not.toContain(say("connection.localDisplay"));
  });

  it("crowns the room's creator wherever the room is hosted, never the site owner, and keeps unlinked endpoints apart", () => {
    setCopy({ lang: "zh" });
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
    const reader = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture)).split('<ul class="visually-hidden">')[1];
    expect(reader.replace(/<\/?span>/g, "")).toContain("<li>Nori（房主、你） 直接从 Kiki 接收画面。");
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
    const owned = renderToStaticMarkup(createElement(ChannelConnectionReport, fixture)).split('<ul class="visually-hidden">')[1].split("</ul></div>")[0];
    expect(owned).toContain("<li>Nori（房主）");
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

  it("counts without topology only the picture hops this page's own flows explain", () => {
    const fixture = channelConnectionPreview("app");
    const rows = channelConnectionRows(fixture.state, fixture.sessionId, null, fixture.metrics, t);
    // The App's hop to this page only displays the picture, seen from either end.
    const hops = (detailOnly: boolean) => rows.filter(row => row.media === "video" && !!row.detailOnly === detailOnly).map(row => row.key.split("/").slice(0, 2).join("/"));
    expect(hops(false).sort()).toEqual(["app/screen-host-receive", "self/screen-self-send"]);
    expect(hops(true).sort()).toEqual(["app/screen-host-send", "self/screen-host-receive"]);
    expect(rows.find(row => row.key.startsWith("self/screen-host-receive"))!.localDisplay).toBe(true);
    expect(rows.filter(row => row.media === "audio").every(row => !row.detailOnly)).toBe(true);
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
    { enabled: false, available: true, reason: "room.transit.declined" },
    { enabled: false, available: false, reason: "room.transit.declined" },
    { enabled: true, available: false, reason: "room.transit.offline" },
  ] as const)("explains blocked room video before joining ($enabled, $available)", ({ enabled, available, reason }) => {
    const { state, roomId, sessionId } = channelConnectionPreview("room");
    const room = state.channel.rooms[0];
    room.serviceRelay = { enabled, available, required: ["voice", "files"] };
    const source = { sessionId: "host", resourceId: "resource", format: "file" as const };
    const watch = { id: "watch", roomId, userId: "host-user", sessionId: source.sessionId,
      source: { kind: "website" as const }, byteSource: source, viewers: [],
      playback: { timeline: "media" as const, position: 0, paused: false, rate: 1, anchorTime: 0 } };
    const channel = { state, sessionId, watchPlayers: new Map() };
    const render = (compact = false) => renderToStaticMarkup(createElement(WatchConnectionStatus, { channel, watch, compact }));
    for (const compact of [true, false]) {
      const html = render(compact);
      expect(html).toContain(say(reason, { kinds: say("room.transit.files") }));
      expect(html).not.toContain(say("connection.watchRoomAvailable"));
    }
    state.watchSubscriptions = [{ id: watch.id, mode: "peer" }];
    state.watchBytes = [{ roomId, activityId: watch.id, source, upstream: null, downstream: [], receiving: true }];
    expect(render()).toContain(say(reason, { kinds: say("room.transit.files") }));
    expect(render()).not.toContain(say("watch.forward.connecting"));
    state.watchBytes[0].upstream = "host";
    expect(render()).toContain(say("connection.watchRoomPath"));
    state.watchBytes[0].upstream = null;
    state.watchBytes[0].receiving = false;
    expect(render()).toContain(say("watch.forward.connecting"));
    state.watchBytes = [];
    const site = { ...watch, source: { kind: "media" as const, url: "https://example.test/video.mp4" } };
    state.watchSubscriptions = [{ id: watch.id, mode: "direct" }];
    expect(renderToStaticMarkup(createElement(WatchConnectionStatus, { channel, watch: site }))).toContain(say("connection.watchDirect"));
    const own = renderToStaticMarkup(createElement(WatchConnectionStatus, { watch,
      channel: { ...channel, watchPlayers: new Map([[watch.id, { media: { localFile: {} } }]]) as unknown as ChannelController["watchPlayers"] } }));
    expect(own).toContain(say("watch.file.sending"));
    expect(own).not.toContain(say("connection.watchDirect"));
    state.watchSubscriptions = [];
    room.serviceRelay.required = ["screen"];
    expect(render()).toContain(say("connection.watchRoomAvailable"));
    room.serviceRelay = { enabled: true, available: true, required: ["files"] };
    expect(render()).toContain(say("connection.watchRoomAvailable"));
    state.watchSubscriptions = [{ id: watch.id, mode: "peer" }];
    state.watchBytes = [{ roomId, activityId: watch.id, source, upstream: null, downstream: [], receiving: true }];
    expect(render()).toContain(say("watch.forward.connecting"));
  });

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

async function screenRouteHistory(flowId: string, includeNetworkAddresses = false) {
  const { events } = JSON.parse(await exportBrowserDebug({ includeNetworkAddresses }));
  return events.filter((entry: { event: string; details: { flowId?: string } }) =>
    entry.event === "screen-route-observed" && entry.details.flowId === flowId)
    .map((entry: { details: object }) => entry.details);
}

describe("two-layer connection details", () => {
  it("waits for video before reporting a connected server hop as forwarding", async () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("sfu-branches");
    state.channel.hostingMode = "hosted";
    state.channel.rooms[0].delivery!.hostSessionId = "site-service";
    state.subscriptions.push("screen-host");
    const { root, container } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const flowId = crypto.randomUUID();
    for (const pair of state.pairs) for (const flow of pair.incoming) if (flow.publicationId === "screen-host") flow.id = flowId;
    const render = (step: "connecting" | "connected" | "ready") => act(() => root.render(createElement(ChannelConnections, {
      roomId, initialSelection: "screen-host",
      channel: {
        state, sessionId, connection: "connected", screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
        nativePreparation: [], receiveStage: () => ({ step, peerId: "site-service", flowId }),
        roomTopology: async () => topology, connectionMetrics: async () => ({ samples: [], unavailable: false }),
      } as unknown as ChannelController,
    })));
    try {
      await render("connecting");
      expect(container.textContent).toContain(say("screen.stage.connectingSite"));
      await render("connected");
      expect(container.textContent).not.toContain(say("connection.pictureViaServer"));
      expect(container.textContent).toContain(say("screen.stage.connectedVia", { route: say("connection.siteForwarding") }));
      await render("ready");
      expect(container.textContent).toContain(say("connection.pictureViaServer"));
      expect(await screenRouteHistory(flowId)).toEqual([
        { publicationId: "screen-host", flowId, route: "unknown" },
        { publicationId: "screen-host", flowId, route: "server" },
      ]);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("says of a watched picture what its tile says", async () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("app");
    state.subscriptions.push("screen-host");
    const screen = state.publications.find(item => item.id === "screen-host")!;
    const pair = state.pairs.find(pair => pair.incoming.some(flow => flow.publicationId === screen.id))!;
    const { root, container } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const summary = async (step: string, pictureFailure?: string, interrupted?: true) => {
      await act(() => root.render(createElement(ChannelConnections, {
        key: crypto.randomUUID(), roomId, initialSelection: screen.id, pictureFailure: () => pictureFailure,
        channel: {
          state, sessionId, connection: "connected", screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
          nativePreparation: [], receiveStage: () => ({ step, peerId: pair.peerId, interrupted }),
          roomTopology: async () => topology, connectionMetrics: async () => ({ samples: [], unavailable: false }),
        } as unknown as ChannelController,
      })));
      return Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("class") === "c3-my-connection-summary")!;
    };
    try {
      // The App this page works through is the viewer's own endpoint, which names nobody.
      expect((await summary("connecting")).textContent).toBe(say("connection.status.connecting"));
      state.subscriptions = [];
      expect((await summary("requesting")).textContent).toBe(say("connection.status.connecting"));
      state.subscriptions = [screen.id];
      Object.assign(pair, { peerId: "friend" });
      pair.incoming.forEach(flow => { flow.presentation = false; });
      expect((await summary("connected")).textContent).toContain(say("screen.stage.connectedVia", { route: say("screen.stage.through", { name: "Kiki" }) }));
      await summary("connected", "request_timeout");
      expect(container.textContent).toContain(say("channel.error.requestTimeout"));
      screen.audience = [{ sessionId, state: "failed", waitingReason: "video_unavailable" }];
      expect(screenAudience(state, screen)[0].unsupportedCodec).toBeUndefined();
      const unavailable = await summary("connected");
      expect(unavailable.textContent).toBe(say("screen.pictureFailed") + say("diagnosis.noPicture"));
      expect((await summary("ready")).textContent).toBe(unavailable.textContent);
      const tile = (stream?: MediaStream, step: "connected" | "ready" = "connected") => renderToStaticMarkup(createElement(ChannelStage, {
        companion: "none", theaterId: null, onTheater: vi.fn(), focusedId: null, canSubscribe: true,
        selectedRoomId: roomId, onOpenConnections: vi.fn(), onRetryPicture: vi.fn(),
        sources: [{
          kind: "screen", id: screen.id, userId: "host", name: "Momo", roomId, roomName: "Room",
          source: { kind: "screen", name: null }, title: null, owned: false, localSource: false, audience: [],
          subscribed: true, paused: false, stage: { step }, stream, ...screenDeliveryStatus(screen, sessionId),
        }],
        onFocus: vi.fn(), onWatch: vi.fn(), onUnwatch: vi.fn(), onPause: vi.fn(), onStop: vi.fn(),
        onPlaybackSettings: vi.fn(), onInputPolicy: vi.fn(), onInputSimultaneous: vi.fn(), onInputShortcut: vi.fn(),
      }));
      const retained = { id: "audio", getAudioTracks: () => [] } as unknown as MediaStream;
      for (const stream of [undefined, retained]) {
        const html = tile(stream);
        expect(html).toContain('data-connection-state="failed"');
        expect(html).toContain(say("diagnosis.noPicture"));
        expect(html).toContain(say("screen.retryPicture"));
        expect(html).not.toContain("AV1");
      }
      screen.audience = [{ sessionId, state: "failed" }];
      expect(tile()).toContain('data-connection-state="recovering"');
      expect(tile(undefined, "ready")).not.toContain(say("screen.deliveryRetry"));
      expect(tile(retained, "ready")).not.toContain('data-connection-state="failed"');
      expect((await summary("routing")).textContent).toContain(say("connection.status.failed"));
      expect((await summary("connecting")).textContent).toContain(say("connection.status.reconnecting"));
      expect((await summary("connected")).textContent).toContain(say("connection.status.reconnecting"));
      // The selected replacement has decoded before the writer learns of its proof.
      expect((await summary("ready")).getElementsByTagName("strong")[0]!.textContent).toBe(say("connection.status.connected"));
      expect((await summary("ready", undefined, true)).getElementsByTagName("strong")[0]!.textContent).toBe(say("connection.status.reconnecting"));
      screen.audience = [{ sessionId, state: "failed", waitingReason: "codec_unsupported_av1" }];
      expect(tile()).toContain('data-connection-state="failed"');
      expect(tile(retained)).not.toContain(say("screen.retryPicture"));
      expect((await summary("connecting")).textContent).toContain(say("channel.error.viewerCodecUnsupported", { codec: "AV1" }));
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("keeps only the observed screen route in reports without requesting topology on export", async () => {
    const { state, roomId, sessionId, topology } = channelConnectionPreview("both");
    state.subscriptions.push("screen-host");
    const relay = state.users.find(person => person.id === "friend-user")!;
    relay.name = "Private Relay Name";
    const edge = { sender: "host", receiver: "friend", proof: "forwardable", selected: true, presentation: false };
    topology.screen!.edges = [edge, { ...edge, sender: "friend", receiver: sessionId, proof: "decoded" }];
    const roomTopology = vi.fn(async () => topology);
    const { root, container } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    vi.useFakeTimers();
    const flowId = crypto.randomUUID();
    const render = () => act(() => root.render(createElement(ChannelConnections, {
      roomId, initialSelection: "screen-host",
      channel: {
        state, sessionId, connection: "connected", screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
        nativePreparation: [], receiveStage: () => ({ step: "ready", peerId: "friend", flowId }),
        roomTopology, connectionMetrics: async () => ({ samples: [], unavailable: false }),
      } as unknown as ChannelController,
    })));
    const observed = { publicationId: "screen-host", flowId, route: "member" };
    try {
      await render();
      expect(container.textContent).toContain(say("connection.pictureViaMember", { name: relay.name }));
      expect(await screenRouteHistory(flowId)).toEqual([observed]);
      expect(roomTopology).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(await screenRouteHistory(flowId, true)).toEqual([observed]);
      roomTopology.mockRejectedValueOnce(new Error("room_unavailable"));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(container.textContent).not.toContain(say("connection.pictureViaMember", { name: relay.name }));
      await act(() => root.render(null));
      expect(await screenRouteHistory(flowId)).toEqual([observed, { ...observed, route: "unknown" }]);
      expect(roomTopology).toHaveBeenCalledTimes(3);
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("guards reference hints strictly to fresh single remote receive hops", () => {
    const { state, sessionId, topology, metrics } = channelConnectionPreview("app");
    const rows = channelConnectionRows(state, sessionId, topology, metrics, t);
    const remoteReceive = rows.find(row => row.key.startsWith("app/screen-host-receive"))!;
    const localHop = rows.find(row => row.localDisplay && row.direction === "receive")!;
    const sendRow = rows.find(row => row.direction === "send" && !row.localDisplay)!;
    expect(isFreshRemoteReceiveRow(remoteReceive, [])).toBe(true);
    expect(isFreshRemoteReceiveRow(remoteReceive, ["connection.appMetricsUnavailable"])).toBe(false);
    expect(isFreshRemoteReceiveRow(remoteReceive, ["connection.browserMetricsUnavailable"])).toBe(true);
    expect(isFreshRemoteReceiveRow({ ...remoteReceive, sampleAgeMs: 5_001 }, [])).toBe(false);
    expect(isFreshRemoteReceiveRow(localHop, [])).toBe(false);
    expect(isFreshRemoteReceiveRow(sendRow, [])).toBe(false);
  });

  it("does not call the picture direct alongside a failed direct connection to the same source", async () => {
    const { state, roomId, sessionId, topology, metrics } = channelConnectionPreview("app");
    const room = state.channel.rooms.find(value => value.id === roomId)!;
    room.available = true;
    room.can = ["read"];
    room.delivery = { bindingId: "binding", hostSessionId: "host" };
    state.subscriptions.push("screen-host");
    const channel = {
      state, sessionId, connection: "connected", appConnected: true,
      screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(), nativePreparation: [{
        roomId, bindingId: "binding", publicationId: "screen-host", pairId: "host-app", flowId: "incoming",
        connectionId: "sender", peerId: "host", direction: "receive", state: "unsuccessful",
      }],
      receiveStage: () => ({ step: "ready" as const, peerId: "app" }),
      screenPlaybackError: () => undefined,
      pendingVoiceReadmission: () => [],
      roomTopology: vi.fn(async () => topology),
      connectionMetrics: vi.fn(async (_room: string, pubId?: string) => ({
        unavailable: false,
        samples: metrics.filter(sample => sample.ownerSessionId === sessionId && (!pubId || sample.publicationId === pubId)),
      })),
    } as unknown as ChannelController;
    const { root, container, dispatch } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const tabs = () => Array.from(container.getElementsByTagName("button")).filter(button => button.getAttribute("role") === "tab");
    const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
    try {
      await act(() => root.render(createElement(ChannelConnections, {
        roomId, channel, initialSelection: "screen-host",
      })));
      await flush();
      expect(tabs()[0]!.getAttribute("aria-selected")).toBe("true");
      expect(container.textContent).toContain(say("connection.status.connected"));
      for (const tab of ["mine", "room"] as const) {
        if (tab === "room") await openTab({ container, dispatch }, tab);
        expect(container.textContent).toContain(say("connection.udpUnsuccessful"));
        expect(container.textContent).not.toContain(say("connection.pictureDirect", { name: "Momo" }));
        expect(container.textContent).toContain(say("voice.details.receiveFrom", { name: "Momo" }));
      }
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("opens screen/voice on My connection, hides topology/forwarding, expands details, and switches to Room network", async () => {
    const { state, roomId, sessionId, topology, metrics } = channelConnectionPreview("both");
    const room = state.channel.rooms.find(value => value.id === roomId)!;
    room.available = true;
    room.can = ["read"];
    room.delivery = { bindingId: "binding", hostSessionId: "host" };
    state.subscriptions.push("screen-host");
    const channel = {
      state, sessionId, connection: "connected", appConnected: false,
      screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(), nativePreparation: [],
      receiveStage: () => ({ step: "ready" as const, peerId: "host" }),
      screenPlaybackError: () => undefined,
      pendingVoiceReadmission: () => [],
      roomTopology: vi.fn(async () => topology),
      connectionMetrics: vi.fn(async (_room: string, pubId?: string) => ({
        unavailable: false,
        samples: metrics.filter(sample => sample.ownerSessionId === sessionId && (!pubId || sample.publicationId === pubId)),
      })),
    } as unknown as ChannelController;
    const { root, container, dispatch } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const tabs = () => Array.from(container.getElementsByTagName("button")).filter(button => button.getAttribute("role") === "tab");
    const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
    try {
      await act(() => root.render(createElement(ChannelConnections, {
        roomId, channel, initialSelection: "screen-host",
      })));
      await flush();
      expect(tabs()[0]!.getAttribute("aria-selected")).toBe("true");
      expect(container.textContent).toContain(say("connection.status.connected"));
      expect(container.textContent).toContain(say("connection.pictureDirect", { name: "Momo" }));
      expect(container.textContent).not.toContain("流畅");
      expect(container.textContent).toContain(say("connection.ref.rtt"));
      expect(container.textContent).toContain(say("connection.ref.loss"));
      expect(say("connection.ref.rtt")).not.toContain(say("stats.roundTripTime"));
      expect(say("connection.ref.loss")).not.toContain(say("stats.loss"));
      expect(container.textContent).not.toContain("实线");
      expect(container.textContent).not.toContain(say("voice.details.forwardTo", { source: "Momo", name: "Kiki" }));
      expect(Array.from(container.getElementsByTagName("path")).filter(el => el.getAttribute("class")?.includes("lr-route-edge"))).toHaveLength(0);

      const more = Array.from(container.getElementsByTagName("button"))
        .find(button => button.getAttribute("class")?.includes("lr-metrics-more"))!;
      await act(() => dispatch("click", more));
      expect(container.textContent).toContain(say("stats.bitrate"));
      expect(Array.from(container.getElementsByTagName("button")).some(button => button.getAttribute("data-metric") === "stats.rtt")).toBe(false);
      expect(container.textContent).not.toContain(say("voice.details.forwardTo", { source: "Momo", name: "Kiki" }));

      await act(() => dispatch("click", tabs()[1]!));
      expect(tabs()[1]!.getAttribute("aria-selected")).toBe("true");
      expect(Array.from(container.getElementsByTagName("path")).filter(el => el.getAttribute("class")?.includes("lr-route-edge")).length).toBeGreaterThan(0);
      expect(container.textContent).not.toContain("实线");

      await act(() => root.render(createElement(ChannelConnections, {
        roomId, channel, initialSelection: "",
      })));
      await flush();
      expect(tabs()[1]!.getAttribute("aria-selected")).toBe("true");
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("keeps both network layers, source sound and one local playback in expanded My connection", async () => {
    const { state, roomId, sessionId, topology, metrics } = channelConnectionPreview("app");
    const upstream = metrics.find(sample => sample.ownerSessionId === "app" && sample.direction === "receive")!;
    const display = metrics.find(sample => sample.ownerSessionId === sessionId && sample.peerId === "app")!;
    state.subscriptions.push(display.publicationId);
    Object.assign(display.metrics, { bitrateKbps: 1896, audioBitrateKbps: null, audioCodec: null });
    let tick = 0;
    const appConnectionMetrics = async (): Promise<NativeConnectionMetrics> => {
      const sampleTimestampMs = ++tick * 1000;
      const stream = (media: "audio" | "video", rid: string | null, kbps: number) => ({
        flowId: upstream.flowId, publicationId: upstream.publicationId, selected: true, direction: "receive" as const,
        media, mid: media, rid, outputId: null, codec: media === "audio" ? "audio/opus" : "video/H264",
        sampleTimestampMs, ageMs: 4, bytes: tick * kbps * 125, packets: tick * 100, rttMs: 24, lossFraction: 0, jitterMs: 2,
      });
      return { sessionId: "app", bindingId: "binding", connections: [{
        connectionId: upstream.connectionId, pairId: upstream.pairId, peerId: upstream.peerId,
        sampleTimestampMs, ageMs: 4, rttMs: 24, bweBps: null,
        streams: [stream("audio", null, 48), stream("video", "low", 620), stream("video", "high", 2239)],
      }] };
    };
    const channel = {
      state, sessionId, connection: "connected", appConnected: true, screenInputs: new Map(), ownedScreens: new Set(),
      watchPlayers: new Map(), nativePreparation: [], receiveStage: () => ({ step: "ready", peerId: "app" }),
      roomTopology: async () => topology, appConnectionMetrics,
      connectionMetrics: async () => ({ unavailable: false, samples: [display] }),
    } as unknown as ChannelController;
    vi.useFakeTimers();
    const { root, container, dispatch } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const buttons = () => Array.from(container.getElementsByTagName("button"));
    const values = (metric: string) => buttons().filter(button => button.getAttribute("data-metric") === metric)
      .map(button => button.getElementsByTagName("b")[0]!.textContent);
    try {
      await act(() => root.render(createElement(ChannelConnections, {
        roomId, channel, initialSelection: display.publicationId,
      })));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(values("stats.resolution")).toEqual(["1920 × 1080"]);
      expect(values("stats.frameRate")).toEqual(["59.8 fps"]);
      const more = buttons().find(button => button.getAttribute("class")?.includes("lr-metrics-more"))!;
      await act(() => dispatch("click", more));
      expect(values("stats.totalVideoBitrate")).toEqual(["2859 kbps"]);
      expect(values("stats.bitrate").sort()).toEqual(["1896 kbps", "2239 kbps", "620 kbps"]);
      expect(values("stats.audio")).toEqual(["48 kbps"]);
      expect(values("stats.decodeMs")).toEqual(["1.4 ms"]);
      expect(values("stats.frameRate").filter(value => value === "59.8 fps")).toHaveLength(2);
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("ages each retained hop independently when browser and App reads fail in turn", async () => {
    const { state, roomId, sessionId, topology, metrics } = channelConnectionPreview("app");
    const upstream = metrics.find(sample => sample.ownerSessionId === "app" && sample.direction === "receive")!;
    const display = metrics.find(sample => sample.ownerSessionId === sessionId && sample.peerId === "app")!;
    state.subscriptions.push(display.publicationId);
    const report: NativeConnectionMetrics = { sessionId: "app", bindingId: "binding", connections: [{
      connectionId: upstream.connectionId, pairId: upstream.pairId, peerId: upstream.peerId,
      sampleTimestampMs: 1000, ageMs: 4, rttMs: 24, bweBps: null, streams: [{
        flowId: upstream.flowId, publicationId: upstream.publicationId, selected: true, direction: "receive",
        media: "video", mid: "video", rid: null, outputId: null, codec: "video/H264", sampleTimestampMs: 1000,
        ageMs: 4, bytes: 1000, packets: 10, rttMs: 24, lossFraction: 0, jitterMs: 2,
      }],
    }] };
    let browserRead = 0, appRead = 0;
    const channel = {
      state, sessionId, connection: "connected", appConnected: true, screenInputs: new Map(), ownedScreens: new Set(),
      watchPlayers: new Map(), nativePreparation: [], receiveStage: () => ({ step: "ready", peerId: "app" }),
      roomTopology: async () => topology,
      connectionMetrics: async () => {
        if (++browserRead === 1) await new Promise(resolve => setTimeout(resolve, 250));
        if (browserRead !== 2) throw new Error("browser unavailable");
        return { unavailable: false, samples: [{ ...display, sampleAgeMs: 25 }] };
      },
      appConnectionMetrics: async () => {
        if (++appRead === 2) throw new Error("App unavailable");
        return report;
      },
    } as unknown as ChannelController;
    vi.useFakeTimers();
    const { root, container, dispatch } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    try {
      await act(() => root.render(createElement(ChannelConnections, {
        roomId, channel, initialSelection: display.publicationId,
      })));
      await openTab({ container, dispatch }, "room");
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(container.textContent).not.toContain(say("connection.sampleStale"));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      const more = Array.from(container.getElementsByTagName("button")).find(button => button.getAttribute("class")?.includes("lr-metrics-more"))!;
      await act(() => dispatch("click", more));
      // A picture through the App has two samples, so each says which one it is, and nothing about its age while fresh.
      expect(container.textContent).toContain(say("connection.networkSample"));
      expect(container.textContent).toContain(say("connection.localDisplaySample"));
      expect(container.textContent).not.toContain(say("connection.sampleStale"));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      // The App is read at its own pace: 250 ms ago, while the page's first read had held that one back.
      expect(container.textContent).not.toContain(say("connection.sampleStale"));
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(container.textContent).toContain(`${say("connection.localDisplaySample")} · ${say("connection.sampleStale")}`);
      expect(container.textContent).not.toContain(`${say("connection.networkSample")} · ${say("connection.sampleStale")}`);
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(["mine", "room"] as const)("shows this device's own numbers while the site has not answered in %s", async tab => {
    const { state, sessionId, metrics, roomId } = channelConnectionPreview("both");
    state.subscriptions.push("screen-host");
    vi.useFakeTimers();
    const { root, container, dispatch } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const page = metrics.find(sample => sample.publicationId === "screen-host" && sample.direction === "receive")!;
    let reads = 0, refuse = (_error: Error) => {};
    const channel = {
      state, sessionId, connection: "connected", appConnected: false, screenInputs: new Map(), ownedScreens: new Set(),
      watchPlayers: new Map(), nativePreparation: [], receiveStage: () => ({ step: "ready", peerId: "host" }),
      roomTopology: () => new Promise((_, reject) => { refuse = reject; }),
      connectionMetrics: async () => ({ unavailable: false, samples: [{ ...page, metrics: { ...page.metrics, framesPerSecond: 30 + reads++ } }] }),
    } as unknown as ChannelController;
    try {
      await act(() => root.render(createElement(ChannelConnections, { roomId, channel, initialSelection: "screen-host" })));
      await openTab({ container, dispatch }, tab);
      expect(container.textContent).toContain("30.0 fps");
      if (tab === "mine") expect(container.textContent).toContain(say("connection.ref.rtt"));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(container.textContent).toContain("31.0 fps");
      // A refusal of the room hides them, however long the statistics could still be read.
      await act(() => refuse(new Error("room_access_required")));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(container.textContent).not.toContain(" fps");
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each(["mine", "room"] as const)("expires a browser reading during a stalled retry in %s", async tab => {
    const { state, sessionId, topology, metrics, roomId } = channelConnectionPreview("both");
    state.subscriptions.push("screen-host");
    vi.useFakeTimers();
    const { root, container, dispatch } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    let count = 0;
    const channel = {
      state, sessionId, connection: "connected", appConnected: false, screenInputs: new Map(), ownedScreens: new Set(),
      watchPlayers: new Map(), nativePreparation: [], receiveStage: () => ({ step: "ready", peerId: "host" }),
      roomTopology: async () => topology,
      connectionMetrics: async () => {
        if (++count === 2 && tab === "room") throw new Error("failed");
        if (count > 1) return new Promise(() => {});
        const page = metrics.find(sample => sample.publicationId === "screen-host" && sample.direction === "receive")!;
        return { unavailable: false, samples: [{ ...page, sampleAgeMs: undefined,
          metrics: { ...page.metrics, sampleTimestampMs: performance.timeOrigin + performance.now() - 500 } }] };
      },
    } as unknown as ChannelController;
    try {
      await act(() => root.render(createElement(ChannelConnections, { roomId, channel, initialSelection: "screen-host" })));
      await openTab({ container, dispatch }, tab);
      if (tab === "mine") expect(container.textContent).toContain(say("connection.ref.rtt"));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(container.textContent).not.toContain(say("connection.sampleStale"));
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(count).toBe(tab === "room" ? 3 : 2);
      if (tab === "room") expect(container.textContent).toContain(say("connection.sampleStale"));
      expect(container.textContent).not.toContain(say("connection.ref.rtt"));
      expect(container.textContent).not.toContain(say("connection.ref.loss"));
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("times voice help from the current speaker's wait, not an earlier speaker", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const { root, container } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    const { state, sessionId, roomId, topology } = channelConnectionPreview("voice");
    const room = state.channel.rooms.find(value => value.id === roomId)!;
    room.available = true;
    room.can = ["read"];
    room.delivery = { bindingId: "binding", hostSessionId: "host" };
    const channel = {
      state, sessionId, connection: "connected", appConnected: false,
      screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(), nativePreparation: [],
      roomTopology: async () => topology, connectionMetrics: async () => ({ unavailable: false, samples: [] }),
      receiveStage: () => undefined, screenPlaybackError: () => undefined,
    } as unknown as ChannelController;
    const draw = async (ids: string[], since?: number, currentRoom = roomId) => {
      state.subscriptions = ids;
      room.id = currentRoom;
      for (const member of state.voice) member.roomId = currentRoom;
      for (const publication of state.publications) publication.roomId = currentRoom;
      const current = { ...channel, receiveStage: () => since === undefined ? undefined : { step: "connecting" as const, since, peerId: "host" } };
      await act(() => root.render(createElement(ChannelConnections, { roomId: currentRoom, channel: current, initialSelection: "voice" })));
    };
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const help = () => container.textContent?.includes(say("diagnosis.guide.voiceAudio"));
    try {
      await draw(["voice-host"]);
      await advance(LONG_WAIT_MS - 1);
      expect(help()).toBe(false);
      await advance(1);
      expect(help()).toBe(true);
      await draw(["voice-friend"], performance.now());
      expect(help()).toBe(false);
      await advance(4000);
      await draw(["voice-host", "voice-friend"]);
      await advance(6000);
      expect(help()).toBe(true);
      await draw(["voice-host"]);
      expect(help()).toBe(false);
      await advance(4000);
      expect(help()).toBe(true);
      await draw(["voice-host"], undefined, "next-room");
      expect(help()).toBe(false);
      await advance(LONG_WAIT_MS);
      expect(help()).toBe(true);
      await draw([]);
      expect(help()).toBe(false);
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("shows reference hints on single voice hop and omits them on mixed multi-speaker, stale, and empty samples", async () => {
    const renderVoice = async (mode: "voice-single" | "voice" | "stale", empty = false, unavailable = false,
      listener: "live" | "absent" | "deafened" | "blocked" | "pending" | "sibling" | "quiet" | "reconnecting" | "interrupted" | "waiting" | "late" = "live", later = "friend") => {
      const waiting = listener === "waiting" || listener === "late";
      const fixture = channelConnectionPreview(mode);
      const { state, sessionId, roomId } = fixture;
      const playing = state.publications.filter(item => item.kind === "voice" && item.sessionId !== sessionId
        && fixture.metrics.some(sample => sample.publicationId === item.id));
      state.subscriptions.push(...playing.map(item => item.id));
      if (listener === "absent") state.voice = state.voice.filter(member => member.sessionId !== sessionId);
      if (listener === "deafened") state.voice.find(member => member.sessionId === sessionId)!.deafened = true;
      if (listener === "quiet") state.voice.forEach(member => member.muted = true);
      if (waiting) {
        state.publications.push({ ...playing[0], id: "later", sessionId: "friend", userId: "friend-user" });
        state.voice.push({ ...state.voice.find(member => member.sessionId === playing[0].sessionId)!, sessionId: "friend" });
        state.subscriptions.push("later");
        state.pairs = [{ id: "later-pair", peerId: later, rooms: [roomId], canReceiveVideoLayers: false, outgoing: [],
          incoming: [{ id: "later-flow", publicationId: "later", selected: true, inputFlowId: null }] }];
      }
      const playback = {
        playing: listener === "sibling" ? playing.map(item => ({ ...item, id: "other", roomId: "other-room" })) : playing,
        renderingBySpeaker: new Map(playing.map(item => [item.sessionId, listener === "blocked" ? { retry() {} } : "playing" as const])),
      };
      const room = fixture.state.channel.rooms.find(value => value.id === fixture.roomId)!;
      room.available = true;
      room.can = ["read"];
      room.delivery = { bindingId: "binding", hostSessionId: "host" };
      const channel = {
        state: fixture.state, sessionId: fixture.sessionId, connection: listener === "reconnecting" ? listener : "connected", appConnected: false,
        screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(), nativePreparation: [],
        receiveStage: () => waiting ? { step: "connecting" as const, peerId: later, since: performance.now() - (listener === "late" ? LONG_WAIT_MS : 0) }
          : { step: "ready" as const, peerId: "host", ...(listener === "interrupted" && { interrupted: true as const }) },
        screenPlaybackError: () => undefined,
        pendingVoiceReadmission: () => listener === "pending" ? [fixture.roomId] : [],
        roomTopology: vi.fn(async () => { if (listener === "reconnecting") throw new Error("disconnected"); return fixture.topology; }),
        connectionMetrics: vi.fn(async () => ({
          unavailable,
          samples: empty ? [] : fixture.metrics.filter(sample => sample.ownerSessionId === fixture.sessionId),
        })),
      } as unknown as ChannelController;
      const { root, container } = mountReactDOM();
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      try {
        await act(() => root.render(createElement(ChannelConnections, {
          roomId: fixture.roomId, channel, playback,
          initialSelection: mode === "stale" ? "screen-host" : "voice",
        })));
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        return container.textContent ?? "";
      } finally {
        await act(() => root.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    };

    const single = await renderVoice("voice-single");
    expect(single).toContain(say("channel.voiceDock.voiceConnected"));
    expect(single).toContain(say("connection.voiceDirect", { name: "Momo" }));
    expect(single).not.toContain(say("voice.details.receiveFrom", { name: "Momo" }));
    expect(single).toContain(say("connection.ref.rtt"));
    expect(single).toContain(say("connection.ref.loss"));

    // Voice runs on between the pages while the channel reconnects, and this page still measures it.
    const reconnecting = await renderVoice("voice-single", false, false, "reconnecting");
    expect(reconnecting).toContain(say("channel.voiceDock.voiceConnected"));
    expect(reconnecting).toContain(say("stats.roundTripTime"));
    expect(reconnecting).not.toContain(say("connection.topologyUnavailable"));

    const interrupted = await renderVoice("voice-single", false, false, "interrupted");
    expect(interrupted).toContain(say("connection.status.reconnecting"));
    expect(interrupted).not.toContain(say("channel.voiceDock.voiceConnected"));
    expect(interrupted).not.toContain(say("connection.voiceDirect", { name: "Momo" }));

    // One voice is heard and another is still on its way: the call is connected, and the missing one is named.
    const waiting = await renderVoice("voice-single", false, false, "waiting");
    expect(waiting).toContain(say("channel.voiceDock.voiceConnected"));
    expect(waiting).toContain(`Kiki ${say("channel.voiceDock.voiceConnecting")}`);
    expect(await renderVoice("voice-single", false, false, "waiting", "host"))
      .toContain(`Kiki ${say("screen.stage.connectingThrough", { name: "Momo" })}`);
    expect(single).not.toContain("Kiki");
    // A voice that stays away is explained as a picture is, where its connection is looked up.
    expect(waiting).not.toContain(say("common.waitingLong"));
    const late = await renderVoice("voice-single", false, false, "late");
    expect(late).toContain(say("common.waitingLong"));
    expect(late).toContain(say("diagnosis.guide.voiceAudio"));

    const voiceFixture = channelConnectionPreview("voice");
    const [hostVoice, friendVoice] = ["voice-host", "voice-friend"].map(id => {
      const page = voiceFixture.metrics.find(sample => sample.publicationId === id)!;
      return { page, network: page };
    });
    expect(voiceRouteLabel(voiceFixture.state, null, hostVoice!, say))
      .toBe(say("connection.voiceDirect", { name: "Momo" }));
    const failed = { ...hostVoice!.network, roomId: voiceFixture.roomId, bindingId: "binding",
      direction: "receive" as const, state: "unsuccessful" as const };
    expect(voiceRouteLabel(voiceFixture.state, null, hostVoice!, say, [failed]))
      .toBe(say("voice.details.receiveFrom", { name: "Momo" }));
    for (const other of [{ ...failed, state: "selected" as const }, { ...failed, peerId: "another-peer" },
      { ...failed, publicationId: "another-publication" }, { ...failed, direction: "send" as const }]) {
      expect(voiceRouteLabel(voiceFixture.state, null, hostVoice!, say, [other]))
        .toBe(say("connection.voiceDirect", { name: "Momo" }));
    }
    for (const relayed of [null, true]) {
      const network = { ...hostVoice!.network, metrics: { ...hostVoice!.network.metrics, relayed } };
      expect(voiceRouteLabel(voiceFixture.state, null, { ...hostVoice!, network }, say))
        .toBe(say("voice.details.receiveFrom", { name: "Momo" }));
    }
    expect(voiceRouteLabel(voiceFixture.state, null, friendVoice!, say))
      .toBe(say("connection.voiceViaMember", { name: "Momo" }));
    expect(voiceRouteLabel(voiceFixture.state, "host", hostVoice!, say))
      .toBe(say("connection.voiceViaServer"));
    expect(voiceRouteLabel(voiceFixture.state, undefined, hostVoice!, say))
      .toBeUndefined();
    for (const listener of ["absent", "deafened", "blocked", "pending", "quiet", "sibling"] as const) {
      const text = await renderVoice("voice-single", false, false, listener);
      expect(text, listener).toContain(say(listener === "absent" ? "channel.voiceDock.notJoined"
        : listener === "pending" ? "channel.voiceDock.voiceConnecting" : listener === "sibling"
        ? "channel.voiceDock.voiceConnected" : "channel.voiceDock.voiceJoined"));
      expect(text, listener).not.toContain(say("connection.voiceDirect", { name: "Momo" }));
      expect(text, listener).not.toContain(say("connection.ref.rtt"));
      expect(text, listener).toContain(say("connection.noSample"));
    }
    const multi = await renderVoice("voice");
    expect(multi).toContain(say("stats.loss"));
    expect(multi).not.toContain(say("stats.avgLoss"));
    expect(multi).toContain(say("stats.avgRtt"));
    expect(multi).not.toContain(say("connection.ref.rtt"));
    expect(multi).not.toContain(say("connection.ref.loss"));
    const stale = await renderVoice("stale");
    expect(stale).not.toContain(say("connection.ref.rtt"));
    expect(stale).not.toContain(say("connection.ref.loss"));
    const degraded = await renderVoice("voice-single", false, true);
    expect(degraded).not.toContain(say("connection.ref.rtt"));
    const empty = await renderVoice("voice-single", true);
    expect(empty).toContain(say("connection.noSample"));
    expect(empty).not.toContain(say("connection.ref.rtt"));
  });
});
