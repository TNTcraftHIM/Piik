import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelConnectionReport } from "../src/client/channel/components/ChannelConnections";
import { describe, expect, it } from "vitest";
import { channelConnectionRows, isFreshRemoteReceiveRow, personalVoiceRows, voiceNetworkSample, voiceRouteLabel } from "../src/client/channel/components/channel-connection-data";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { say } from "../src/client/ui/copy";

function linkedVoice() {
  const { state, metrics, sessionId } = channelConnectionPreview("voice-single");
  const page = metrics.find(sample => sample.publicationId === "voice-host")!;
  const pair = state.pairs.find(item => item.id === page.pairId)!;
  state.sessions.find(item => item.id === sessionId)!.helperSessionId = "app";
  pair.peerId = page.peerId = "app";
  const flow = pair.incoming.find(item => item.id === page.flowId)!;
  flow.inputFlowId = "upstream";
  const app = { ...page, connectionId: "external", metrics: { ...page.metrics, rttMs: 84, packetLossPercent: 2 },
    ownerSessionId: "app", peerId: "host", pairId: "upstream-pair", flowId: "upstream" };
  const samples = [page, app];
  const row = channelConnectionRows(state, sessionId, null, samples, say).find(item => item.connectionId === app.connectionId)!;
  const network = () => voiceNetworkSample(state, page, samples, "service");
  const label = () => {
    const hop = network();
    return hop && voiceRouteLabel(state, "service", { page, network: hop }, say);
  };
  return { state, flow, page, app, samples, row, label, network };
}

describe("voice delivery through a linked App", () => {
  it("counts one playback path and keeps other subscribers' traffic out of personal details", () => {
    const { state, page, app, samples } = linkedVoice();
    const active = [state.publications.find(item => item.id === page.publicationId)!];
    const relay = { ...app, direction: "send" as const, peerId: "friend" };
    const result = personalVoiceRows(state, "self", "room", active, true, [...samples, relay], "service", [], say);
    expect(result.receiveRows).toHaveLength(1);
    expect(result.sendRows).toEqual([]);
    expect(result.receiveRows[0]).toMatchObject({ source: "app", label: "Momo", metrics: { rttMs: 84, packetLossPercent: 2 } });
    expect(personalVoiceRows(state, "self", "room", [], false, samples, "service", [], say).receiveRows).toEqual([]);
    expect(personalVoiceRows(state, "self", "room", active, true, [page], "service", [], say).receiveRows).toEqual([]);
  });

  it("counts only the network input and retains local voice delivery in details", () => {
    const { state, page, app, samples } = linkedVoice();
    const rows = channelConnectionRows(state, "self", null, samples, say);
    expect(rows.filter(row => !row.detailOnly).map(row => row.connectionId)).toEqual([app.connectionId]);
    const delivery = rows.find(row => row.connectionId === page.connectionId)!;
    expect(delivery.detailOnly).toBe(true);
    expect(delivery.localDisplay).toBeUndefined();
    expect(delivery.label).toBe(say("connection.localVoiceFromApp"));
    expect(isFreshRemoteReceiveRow(delivery, [])).toBe(false);
    const playing = state.publications.filter(p => p.id === page.publicationId);
    const personal = personalVoiceRows(state, "self", "room", playing, true, samples, undefined, [], say);
    expect(isFreshRemoteReceiveRow(personal.receiveRows[0]!, [])).toBe(true);
    expect(personal.single?.network).toBe(app);
    expect(voiceRouteLabel(state, undefined, personal.single!, say)).toBeUndefined();
  });

  it("does not promote a local hop when its upstream is stale or missing", () => {
    const { state, page, app, samples } = linkedVoice();
    app.sampleAgeMs = 6000;
    for (const readings of [samples, [page]]) {
      const rows = channelConnectionRows(state, "self", null, readings, say);
      expect(rows.some(row => isFreshRemoteReceiveRow(row, []))).toBe(false);
      expect(voiceNetworkSample(state, page, readings, undefined)).toBeUndefined();
    }
  });

  it("keeps remote sends and the site service independent of local delivery", () => {
    const { state, page, app } = linkedVoice();
    const send = { ...app, direction: "send" as const, peerId: "friend" };
    expect(channelConnectionRows(state, "self", null, [send], say)[0]?.detailOnly).toBeFalsy();
    const report = (transitSession?: string) => renderToStaticMarkup(createElement(ChannelConnectionReport, {
      state, roomId: "room", sessionId: "self", topology: null, transitSession, metrics: [page],
    }));
    expect(report()).not.toContain('data-media="audio" data-direction="receive"');
    expect(report("app")).toContain('data-media="audio" data-direction="receive"');
    expect(voiceNetworkSample(state, page, [page], "app")).toBe(page);
    const active = state.publications.filter(p => p.id === page.publicationId);
    const personal = personalVoiceRows(state, "self", "room", active, true, [page], "app", [], say);
    expect(isFreshRemoteReceiveRow(personal.receiveRows[0]!, [])).toBe(true);
  });

  it("takes RTT, loss and connection identity from the same upstream sample", () => {
    const { network, page, app } = linkedVoice();
    expect(network()).toBe(app);
    expect(network()).toMatchObject({ connectionId: "external", metrics: { rttMs: 84, packetLossPercent: 2 } });
    expect(page.metrics).toMatchObject({ rttMs: 24, packetLossPercent: .2 });
  });

  it("keeps a direct page sample and rejects stale or unavailable evidence", () => {
    const { state, metrics } = channelConnectionPreview("voice-single");
    const page = metrics[0]!;
    expect(voiceNetworkSample(state, page, metrics, null)).toBe(page);
    expect(voiceNetworkSample(state, page, metrics, null, ["connection.browserMetricsUnavailable"])).toBeUndefined();
    expect(voiceNetworkSample(state, { ...page, sampleAgeMs: undefined }, metrics, null)).toBeUndefined();
  });

  it("uses the selected input even though voice has no screen presentation flag", () => {
    const { app, label } = linkedVoice();
    expect(label()).toBe(say("connection.voiceDirect", { name: "Momo" }));
    app.peerId = "friend";
    expect(label()).toBe(say("connection.voiceViaMember", { name: "Kiki" }));
    app.peerId = "service";
    expect(label()).toBe(say("connection.voiceViaServer"));
  });

  it("does not name the listener or guess from a different publication, flow or helper", () => {
    const { app, samples, label, flow, network } = linkedVoice();
    samples.pop();
    expect(network()).toBeUndefined();
    expect(label()).toBeUndefined();
    for (const change of [{ publicationId: "voice-friend" }, { flowId: "old" }, { ownerSessionId: "other" },
      { peerId: "self" }, { selected: false }, { sampleAgeMs: 6000 }]) {
      samples[1] = { ...app, ...change };
      expect(network()).toBeUndefined();
      expect(label()).toBeUndefined();
    }
    samples[1] = app;
    flow.selected = false;
    expect(label()).toBeUndefined();
  });

  it("requires both endpoints to have current evidence and follows an approved source helper", () => {
    const { state, samples, app, page, label } = linkedVoice();
    const host = state.sessions.find(session => session.id === "host")!;
    state.sessions.push({ ...host, id: "sender-app" });
    host.helperSessionId = app.peerId = "sender-app";
    expect(label()).toBe(say("connection.voiceDirect", { name: "Momo" }));
    for (const reason of ["connection.appMetricsUnavailable", "connection.browserMetricsUnavailable"]) {
      expect(voiceNetworkSample(state, page, samples, null, [reason])).toBeUndefined();
    }
    samples.push({ ...app, peerId: "friend" });
    expect(voiceNetworkSample(state, page, samples, null)).toBeUndefined();
    expect(label()).toBeUndefined();
  });

  it("distinguishes two members sharing a name", () => {
    const { state, app, label } = linkedVoice();
    state.users.find(user => user.id === "friend-user")!.name = "Momo";
    const direct = label();
    expect(direct).toContain("Momo #");
    app.peerId = "friend";
    expect(label()).toContain("Momo #");
    expect(label()?.match(/#[A-Z0-9]+/)?.[0]).not.toEqual(direct?.match(/#[A-Z0-9]+/)?.[0]);
  });
});

it("requires a measured age for receive references", () => {
  const { row } = linkedVoice();
  expect(isFreshRemoteReceiveRow(row, [])).toBe(true);
  expect(isFreshRemoteReceiveRow({ ...row, sampleAgeMs: undefined }, [])).toBe(false);
});

it("excludes the App's outgoing half of the same local voice handoff", () => {
  const { state, samples, page } = linkedVoice();
  const sent = { ...page, ownerSessionId: "app", peerId: "self", connectionId: "local-app", direction: "send" as const };
  const [handoff] = channelConnectionRows(state, "self", null, [sent], say);
  expect(handoff).toMatchObject({ label: say("connection.localVoiceToBrowser"), detailOnly: true });
  expect(handoff?.peer).toBeUndefined();
  const report = renderToStaticMarkup(createElement(ChannelConnectionReport, {
    state, roomId: "room", sessionId: "self", topology: null, metrics: [...samples, sent],
  }));
  expect(report).toContain('data-media="audio" data-direction="receive"');
  expect(report).not.toContain('data-media="audio" data-direction="send"');
});

it("names the active site service in voice details without a screen graph", () => {
  const { state, page } = linkedVoice();
  const [row] = channelConnectionRows(state, "self", null, [page], say, "app");
  expect(row?.label).toBe(say("connection.fromRelay"));
  expect(row?.peer).toBeUndefined();
  const outgoing = linkedVoiceSend();
  const [sent] = channelConnectionRows(outgoing.state, outgoing.sessionId, null, [outgoing.page], say, "app");
  expect(sent?.label).toBe(say("connection.toRelay"));
  const forwarded = { ...outgoing.sent, publicationId: page.publicationId, peerId: "service" };
  const [relay] = channelConnectionRows(state, "self", null, [forwarded], say, "service");
  expect(relay?.label).toBe(say("voice.details.forwardTo", { source: "Momo", name: say("host.topology.relay") }));
});

function linkedVoiceSend() {
  const { state, metrics, sessionId, roomId } = channelConnectionPreview("voice-single");
  const page = metrics.find(sample => sample.publicationId === "voice-self" && sample.direction === "send")!;
  const pair = state.pairs.find(item => item.id === page.pairId)!;
  state.sessions.find(item => item.id === sessionId)!.helperSessionId = "app";
  pair.peerId = page.peerId = "app";
  page.connectionId = "page-to-app";
  const received = { ...page, direction: "receive" as const, ownerSessionId: "app", peerId: sessionId,
    connectionId: "app-from-page", metrics: { ...page.metrics, rttMs: 1 } };
  const sent = { ...page, ownerSessionId: "app", peerId: "friend", pairId: "external-pair", flowId: "external-flow",
    connectionId: "app-to-friend", metrics: { ...page.metrics, rttMs: 82, packetLossPercent: 3 } };
  return { state, sessionId, roomId, page, received, sent };
}

it("counts only the App's external send when this page sends its voice through its own App", () => {
  const { state, sessionId, roomId, page, received, sent } = linkedVoiceSend();
  const details = channelConnectionRows(state, sessionId, null, [page, received], say);
  expect(details.map(row => row.label)).toEqual([say("connection.localVoiceToApp"), say("connection.localVoiceFromBrowser")]);
  expect(details.every(row => row.detailOnly)).toBe(true);
  const result = personalVoiceRows(state, sessionId, roomId, [], true, [page, received, sent], null, [], say);
  expect(result.receiveRows).toEqual([]);
  expect(result.sendRows).toHaveLength(1);
  expect(result.sendRows[0]).toMatchObject({ source: "app", direction: "send", connectionId: sent.connectionId,
    metrics: { rttMs: 82, packetLossPercent: 3 } });
  expect(personalVoiceRows(state, sessionId, roomId, [], true, [page, received], null, [], say).sendRows).toEqual([]);
});

it("keeps the page's voice send to the site service even when its own App provides that service", () => {
  const { state, sessionId, roomId, page, received } = linkedVoiceSend();
  const result = personalVoiceRows(state, sessionId, roomId, [], true, [page, received], "app", [], say);
  expect(result.receiveRows).toEqual([]);
  expect(result.sendRows).toHaveLength(1);
  expect(result.sendRows[0]).toMatchObject({ source: "browser", direction: "send", connectionId: page.connectionId });
});
