import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";

const fallbackTransit = { screen: "auto", voice: "auto", files: "auto" };

test("Browser WASM saves room consent, keeps Read separate and derives fresh service socket proof", async () => {
  const rust = await import("../crates/browser/pkg/piik_browser.js");
  await rust.default({ module_or_path: await readFile("crates/browser/pkg/piik_browser_bg.wasm") });
  const [ownerUser, viewerUser, operatorUser, owner, viewer, service, binding, ownerSocket, serviceSocket] = Array.from({ length: 9 }, () => crypto.randomUUID());
  const settings = { name: "Private", icon: "couch", access: "private", hidden: true };
  const policy = JSON.parse(rust.create_room_policy(JSON.stringify({ ...settings, id: "transit-adapter", creatorId: ownerUser, password: null })));
  expect(policy.allowServiceRelay).toBe(true);
  policy.grants.push(viewerUser);
  const host = new rust.RoomHost(JSON.stringify(policy));
  const endpoints = Object.fromEntries([[owner, ownerUser], [viewer, viewerUser], [service, operatorUser]].map(([session, user]) => [session, { member: { userId: user }, connected: true, canUsePeerTransport: true }]));
  let revision = 0;
  let serviceEndpoint: { sessionId: string; connectionId: string } | null = { sessionId: service, connectionId: serviceSocket };
  let confirmedPairs: string[][] = [];
  const turn = (action: object, failedPairs: object[] = [], commit = true) => {
    const offer = serviceEndpoint && { ...serviceEndpoint, kinds: { screen: true, voice: true, files: true } };
    const work = JSON.parse(host.dispatch(JSON.stringify({ now: 100, bindingId: binding, hostingMode: "lightweight", channelOwnerId: ownerUser, hostSessionId: owner, revision: ++revision, endpoints, confirmedPairs, serviceEndpoint: offer, transitPolicy: fallbackTransit, failedPairs, action })));
    expect(work.history).toBeNull();
    return JSON.parse(commit ? host.finish() : host.abort("storage_failed"));
  };
  const context = { connection: ownerSocket, sessionId: owner, requestId: "preference", now: 100 };
  const preference = (allowed: boolean) => ({ type: "command", context, command: { type: "update_room", roomId: policy.id, ...settings, allowServiceRelay: allowed } });
  try {
    const initial = turn({ type: "sync" });
    expect(initial.projection.historyLineage).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(turn(preference(false), [], false).reply.result).toEqual({ type: "error", code: "storage_failed" });
    expect(JSON.parse(host.policy()).allowServiceRelay).toBe(true);
    expect(turn(preference(false)).reply.result.type).toBe("done");
    expect(JSON.parse(host.policy()).allowServiceRelay).toBe(false);
    expect(turn(preference(true)).reply.result.type).toBe("done");
    expect(JSON.parse(host.policy()).allowServiceRelay).toBe(true);
    expect(JSON.parse(host.summary())).not.toHaveProperty("allowServiceRelay");
    for (const sessionId of [owner, viewer]) turn({ type: "command", context: { ...context, sessionId },
      command: { type: "voice", roomId: policy.id, joined: true, muted: false, deafened: false } });
    const publicationId = crypto.randomUUID();
    turn({ type: "command", context, command: { type: "publish", publication: { id: publicationId, roomId: policy.id, kind: "voice" } } });
    const failedPairs = [{ first: owner, second: viewer, revision: revision + 1 }];
    expect(turn({ type: "sync" }, failedPairs).projection.flows).toEqual([]);
    confirmedPairs = [[owner, service].sort(), [service, viewer].sort()];
    const repairing = turn({ type: "sync" }, failedPairs);
    expect(repairing.projection.views[service]).toMatchObject({ transitEndpoint: serviceEndpoint, reading: false, subscriptions: [], watchSubscriptions: [] });
    // A view that permits nothing carries no names.
    expect(repairing.projection.views[service]).not.toHaveProperty("can");
    expect(repairing.projection.views[service]).not.toHaveProperty("transit");
    expect(JSON.parse(host.policy()).grants).toEqual([viewerUser]);
    expect(repairing.projection.flows).toContainEqual(expect.objectContaining({ sender: owner, receiver: service }));
    serviceEndpoint = { sessionId: service, connectionId: crypto.randomUUID() };
    confirmedPairs = [];
    const replaced = turn({ type: "sync" }, failedPairs);
    expect(replaced.projection.views[service]).toBeUndefined();
    expect(replaced.projection.flows).toEqual([]);
    serviceEndpoint = null;
    const unavailable = turn({ type: "sync" });
    expect(unavailable.projection.allowServiceRelay).toBe(true);
    expect(unavailable.projection.views[service]).toBeUndefined();
    expect(turn(preference(false)).reply.result.type).toBe("done");
    expect(JSON.parse(host.policy()).allowServiceRelay).toBe(false);
    expect(JSON.parse(host.policy()).grants).toEqual([viewerUser]);
  } finally { host.free(); }
});

test("public Read does not retain pure site forwarding after the saved preference is Off", async () => {
  const rust = await import("../crates/browser/pkg/piik_browser.js");
  await rust.default({ module_or_path: await readFile("crates/browser/pkg/piik_browser_bg.wasm") });
  const [owner, viewer, service, binding] = Array.from({ length: 4 }, () => crypto.randomUUID());
  const settings = { name: "Public", icon: "couch", access: "public", hidden: false };
  const policy = JSON.parse(rust.create_room_policy(JSON.stringify({ id: "public-transit", creatorId: owner, ...settings })));
  const host = new rust.RoomHost(JSON.stringify(policy));
  const endpoints = Object.fromEntries([owner, viewer, service].map(session => [session,
    { member: { userId: session }, connected: true, canUsePeerTransport: true }]));
  let revision = 0;
  const context = (sessionId: string) => ({ connection: sessionId, sessionId, requestId: crypto.randomUUID(), now: 100 });
  let confirmedPairs: string[][] = [];
  const turn = (action: object, failedPairs: object[] = []) => {
    host.dispatch(JSON.stringify({ now: 100, bindingId: binding, hostingMode: "lightweight", channelOwnerId: owner, hostSessionId: owner, revision: ++revision,
      endpoints, confirmedPairs, serviceEndpoint: { sessionId: service, connectionId: service, kinds: { screen: true, voice: true, files: true } }, transitPolicy: fallbackTransit, failedPairs, action }));
    return JSON.parse(host.finish());
  };
  const preference = (allowed: boolean) => ({ type: "command", context: context(owner),
    command: { type: "update_room", roomId: policy.id, ...settings, allowServiceRelay: allowed } });
  try {
    turn({ type: "sync" }); turn(preference(true));
    for (const sessionId of [owner, viewer]) turn({ type: "command", context: context(sessionId),
      command: { type: "voice", roomId: policy.id, joined: true, muted: false, deafened: false } });
    turn({ type: "command", context: context(owner), command: { type: "publish",
      publication: { id: crypto.randomUUID(), roomId: policy.id, kind: "voice" } } });
    confirmedPairs = [[owner, service].sort(), [service, viewer].sort()];
    const current = turn({ type: "sync" }, [{ first: owner, second: viewer, revision: revision + 1 }]);
    expect(current.projection.views[service].transitEndpoint.sessionId).toBe(service);
    const off = turn(preference(false));
    expect(off.projection.flows).toEqual([]);
    expect(off.projection.views[service]).toMatchObject({ can: ["read"] });
    expect(off.projection.views[service]).not.toHaveProperty("transitEndpoint");
    expect(off.projection.views[service]).not.toHaveProperty("transit");
    expect(JSON.parse(host.policy()).allowServiceRelay).toBe(false);
  } finally { host.free(); }
});

test.each([true, false])("revoking a screen relay preserves a healthy sibling through late feedback (spare ready: %s)", async warm => {
  const rust = await import("../crates/browser/pkg/piik_browser.js");
  await rust.default({ module_or_path: await readFile("crates/browser/pkg/piik_browser_bg.wasm") });
  const [source, relay, spare, moved, healthy, publicationId, bindingId] = Array.from({ length: 7 }, () => crypto.randomUUID());
  const roomId = "private";
  const policy = JSON.parse(rust.create_room_policy(JSON.stringify({
    id: roomId, name: "Private", icon: "couch", access: "private", hidden: true, creatorId: source,
  })));
  policy.grants.push(relay, spare, moved, healthy);
  policy.relayCapacity = 3;
  const host = new rust.RoomHost(JSON.stringify(policy));
  const endpoints = Object.fromEntries([source, ...policy.grants].map(session => [session,
    { member: { userId: session }, connected: true, canUsePeerTransport: true }]));
  const confirmedPairs = [[source, relay], [source, spare], [relay, moved], [spare, healthy]].map(edge => edge.sort());
  let revision = 0;
  type Flow = { id: string; sender: string; receiver: string; selected: boolean; inputFlowId?: string };
  let flows: Flow[] = [];
  const context = (sessionId: string) => ({ connection: sessionId, sessionId, requestId: crypto.randomUUID(), now: 100 + revision });
  const turn = (action: object, stale = false) => {
    host.dispatch(JSON.stringify({ now: 100 + revision, bindingId, hostingMode: "lightweight", channelOwnerId: source,
      hostSessionId: source, revision: ++revision, endpoints, confirmedPairs, transitPolicy: fallbackTransit, action }));
    const output = JSON.parse(host.finish());
    if (stale) expect(output.reply.result).toMatchObject({ type: "error", code: "unassigned_flow" });
    else if (output.reply) expect(output.reply.result.type).toBe("done");
    flows = output.projection.flows;
    return output.projection;
  };
  const selected = (viewer: string) => flows.find(flow => flow.receiver === viewer && flow.selected);
  const report = (flow: Flow, state = "decoded", stale = false) => turn({ type: "flow_state", context: context(flow.receiver),
    sender: flow.sender, receiver: flow.receiver, flowId: flow.id, state }, stale);
  try {
    turn({ type: "sync" });
    turn({ type: "command", context: context(source), command: { type: "publish", publication: {
      id: publicationId, roomId, kind: "screen", source: { kind: "screen", name: null },
      videoSettings: { ceiling: { resolution: { width: 1280, height: 720 }, maxFramerate: 30, maxBitrate: 2500000 }, degradationPreference: "balanced" },
    } } });
    for (const viewer of [relay, spare, moved, healthy]) {
      turn({ type: "command", context: context(viewer), command: { type: "subscribe", publicationId, enabled: true } });
      report(selected(viewer)!);
    }
    const retired = selected(moved)!, parent = selected(spare)!, sibling = selected(healthy)!;
    expect(retired.sender).toBe(relay);
    expect(sibling.sender).toBe(spare);
    const check = () => {
      expect(selected(spare)).toEqual(parent);
      expect(selected(healthy)).toEqual(sibling);
      expect(flows.some(flow => flow.receiver === relay || flow.sender === relay)).toBe(false);
    };
    if (warm) {
      confirmedPairs.push([spare, moved].sort());
      turn({ type: "sync" });
      expect(selected(moved)).toEqual(retired);
    }
    expect(turn({ type: "revoke", context: context(source), target: { userId: relay } }).views[relay]).toBeUndefined();
    check();
    if (!warm) {
      expect(selected(moved)).toBeUndefined();
      confirmedPairs.push([spare, moved].sort());
      turn({ type: "sync" });
      check();
    }
    const fresh = selected(moved)!;
    expect(fresh.sender).toBe(spare);
    expect(fresh.inputFlowId).toBe(parent.id);
    expect(fresh.id).not.toBe(retired.id);
    report(fresh);
    check();
    for (const stale of ["decoded", "failed"]) {
      report(retired, stale, true);
      check();
      expect(selected(moved)?.id).toBe(fresh.id);
    }
  } finally { host.free(); }
});
