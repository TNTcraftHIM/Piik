import "./fixtures/wasm-runtime";
import { ForwardingBudget, LimitedCopies } from "../crates/browser/pkg/piik_browser.js";
import { afterEach, expect, test, vi } from "vitest";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import type { ChannelCommand, ChannelSnapshot } from "../src/client/channel/protocol";
import { ForwardingPlan, type ForwardingPlanPort } from "../src/client/channel/forwarding-plan";
import { RTC_STATS_SAMPLE_MS } from "../src/client/webrtc/stats";

afterEach(() => { vi.useRealTimers(); });

function fixture(check = false, previousFlowId?: string | null, rule?: LimitedCopies) {
  vi.useFakeTimers();
  const state = {
    channel: { rooms: [] }, linkedOutputs: { localMedia: [] as string[] },
    pairs: ["one", "two", "extra"].map(id => ({ id, outgoing: [{ id, publicationId: "screen", selected: true }] })),
  };
  const media = {
    update() {}, forgetScreenLimit: vi.fn(), refreshLocalScreenSizes: () => false,
    screenCopyLimits: vi.fn(async (): Promise<unknown[]> => []),
    senderRates: vi.fn(async (local: Set<string>) => ({
      paths: { one: {}, two: {} }, outputs: local.has("one") ? {} : { one: 42 }, copyCosts: {}, sentOutputs: [] as string[],
    })),
    videoSendSamples: vi.fn(() => new Set<string>()),
    screenCopyStartupCost: () => 50,
  };
  const budget = {
    reconnected() {}, apply: () => JSON.stringify({ snapshot: state, commands: [], capacity: [],
      pending: check ? { pairId: "extra", flowId: "extra", publicationId: "screen", ...(previousFlowId !== undefined ? { previousFlowId } : { checkId: "same" }) } : null }),
    screen_reference_fits: vi.fn(() => "null"),
    screen_copy_decision: vi.fn((_state: string, _rates: string) => '{"fits":true}'),
    resolve_screen_copy_without_reference: vi.fn(() => false),
    resolve_screen_copy: vi.fn((_candidate: string, _fits: boolean) => false),
  };
  const send = vi.fn<(command: ChannelCommand) => void>();
  const port = {
    view: () => ({ connection: "connected", sessionId: "me", self: { id: "user" }, forwardingLimit: -1 }),
    snapshot: () => state, media: () => media, forwardingBudget: () => budget,
    send, limitedCopies: () => rule ?? ({ observe: () => "[]" }), delivery: () => ({ update() {} }),
    attachments: () => ({ update() {} }), planned() {},
  } as unknown as ForwardingPlanPort;
  const plan = new ForwardingPlan(port);
  plan.admit("me", true);
  const apply = () => plan.apply("me", port.snapshot()!, "user");
  return { apply, media, budget, state, plan, send };
}

test("a replacement starts observation even if the last old copy retires mid-read", async () => {
  const { apply, media, state } = fixture();
  let finish!: () => void;
  media.screenCopyLimits.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
  state.pairs = state.pairs.slice(0, 1);
  apply();
  await vi.advanceTimersByTimeAsync(RTC_STATS_SAMPLE_MS);
  state.pairs[0].outgoing[0].id = "replacement";
  apply();
  finish();
  await vi.advanceTimersByTimeAsync(3 * RTC_STATS_SAMPLE_MS);
  expect(media.screenCopyLimits).toHaveBeenCalledTimes(2);
});

test.each(["pause and resume", "local", "member update"] as const)(
  "a delayed limitation batch keeps only uninterrupted external copies across %s", async change => {
    const rule = new LimitedCopies();
    const { apply, media, state, plan, send } = fixture(false, undefined, rule);
    const [pair, a, b] = Array.from({ length: 3 }, () => crypto.randomUUID());
    const screens = [a, b].map(id => ({ id, publicationId: crypto.randomUUID(), selected: true }));
    state.pairs = [{ id: pair, outgoing: screens }];
    const snapshot = Object.assign(state, {
      publications: screens.map(flow => ({ id: flow.publicationId, kind: "screen", paused: false })),
      users: [{ id: "other", name: "Bo" }],
    }) as unknown as ChannelSnapshot;
    const update = (changeState: () => void) => {
      const previous = structuredClone(snapshot);
      changeState();
      plan.forgetDeselected(previous, snapshot);
      apply();
    };
    // A has finished reading. B holds the same batch open. Each window alone covers the six-second run.
    let finish!: () => void;
    media.screenCopyLimits.mockImplementationOnce(async () => {
      const first = [pair, a, [0, 6000, true]];
      await new Promise<void>(resolve => { finish = resolve; });
      return [first, [pair, b, [0, 6000, true]]];
    });
    try {
      apply();
      await vi.advanceTimersByTimeAsync(RTC_STATS_SAMPLE_MS);
      if (change === "pause and resume") {
        update(() => { snapshot.publications[0].paused = true; });
        update(() => { snapshot.publications[0].paused = false; });
      } else if (change === "local") update(() => { state.linkedOutputs.localMedia = [a]; });
      else update(() => { snapshot.users[0].name = "Ada"; });
      finish();
      await vi.advanceTimersByTimeAsync(0);
      const reports = send.mock.calls.flatMap(([command]) => command.type === "flow_state" && command.state === "limited"
        && command.pairId === pair ? [command.flowId] : []);
      expect(reports.sort()).toEqual(change === "member update" ? [a, b].sort() : [b]);
    } finally { plan.suspend(); rule.free(); }
  });

test("an unchanged pending check restarts both samples when an output becomes local", async () => {
  const { apply, media, state, budget } = fixture(true);
  apply();
  await vi.advanceTimersByTimeAsync(1);
  state.linkedOutputs.localMedia = ["one"];
  apply();
  await vi.advanceTimersByTimeAsync(2 * RTC_STATS_SAMPLE_MS);
  expect(budget.screen_copy_decision).toHaveBeenCalledTimes(1);
  expect(JSON.parse(budget.screen_copy_decision.mock.calls[0][1]).outputs).not.toHaveProperty("one");
  expect(media.senderRates.mock.calls.slice(-2).map(([local]) => local.has("one"))).toEqual([true, true]);
});

test("reordered local outputs leave the same sample window running", async () => {
  const { apply, media, state, budget } = fixture(true);
  state.linkedOutputs.localMedia = ["one", "other"];
  apply();
  await vi.advanceTimersByTimeAsync(1);
  state.linkedOutputs.localMedia = ["other", "one"];
  apply();
  await vi.advanceTimersByTimeAsync(2 * RTC_STATS_SAMPLE_MS);
  expect(media.senderRates).toHaveBeenCalledTimes(2);
  expect(budget.screen_copy_decision).toHaveBeenCalledTimes(1);
});

test.each(["sent", "lost", "cancelled"])("a previous copy first seen mid-window is sampled once more (%s)", async outcome => {
  const { apply, media, budget, plan } = fixture(true, "two");
  media.videoSendSamples.mockImplementation(() => new Set(media.senderRates.mock.calls.length >= 2 ? ["two"] : []));
  media.senderRates.mockImplementation(async () => ({
    paths: { one: {}, two: {} }, outputs: { one: 42 }, copyCosts: {},
    sentOutputs: outcome === "sent" && media.senderRates.mock.calls.length === 3 ? ["two"] : [],
  }));
  budget.screen_copy_decision.mockImplementation((_, rates) =>
    JSON.stringify({ fits: JSON.parse(rates).sentOutputs.includes("two") ? true : null }));
  apply();
  await vi.advanceTimersByTimeAsync(RTC_STATS_SAMPLE_MS);
  expect(budget.resolve_screen_copy).not.toHaveBeenCalled();
  if (outcome === "cancelled") plan.suspend();
  else apply();
  await vi.advanceTimersByTimeAsync(3 * RTC_STATS_SAMPLE_MS);
  expect(media.senderRates).toHaveBeenCalledTimes(outcome === "cancelled" ? 2 : 3);
  if (outcome === "cancelled") expect(budget.resolve_screen_copy).not.toHaveBeenCalled();
  else {
    expect(budget.resolve_screen_copy).toHaveBeenCalledTimes(1);
    expect(budget.resolve_screen_copy).toHaveBeenCalledWith(expect.any(String), outcome === "sent");
  }
});

test.each(["ready", "short", "lost", "cancelled", "linked", "no estimate", "old sample", "enough", "no sender"] as const)(
  "the first standalone reference gets at most one complete sender window (%s)", async outcome => {
    const { apply, media, budget, plan } = fixture(true, outcome === "linked" ? undefined : null);
    const polls = () => media.senderRates.mock.calls.length;
    media.videoSendSamples.mockImplementation(() => new Set(outcome !== "no sender" && (outcome === "old sample" || polls() >= 2) ? ["one"] : []));
    media.senderRates.mockImplementation(async () => ({
      paths: { one: outcome === "no estimate" ? {} : outcome === "ready" && polls() === 3 ? { availableBps: 80, sentBps: 20 } : { availableBps: 80 },
        two: outcome === "short" || outcome === "enough" ? { availableBps: outcome === "short" ? 60 : 100, sentBps: 30 } : {} },
      outputs: {}, copyCosts: {}, sentOutputs: [] as string[],
    }));
    budget.screen_copy_decision.mockImplementation(() => JSON.stringify({
      fits: outcome === "short" ? false : outcome === "enough" || outcome === "ready" && polls() === 3 ? true : null,
    }));
    apply();
    await vi.advanceTimersByTimeAsync(RTC_STATS_SAMPLE_MS);
    const retry = ["ready", "lost", "cancelled"].includes(outcome);
    if (retry) expect(budget.resolve_screen_copy).not.toHaveBeenCalled();
    if (outcome === "cancelled") plan.suspend();
    await vi.advanceTimersByTimeAsync(3 * RTC_STATS_SAMPLE_MS);
    expect(polls()).toBe(retry && outcome !== "cancelled" ? 3 : 2);
    if (outcome === "cancelled") expect(budget.resolve_screen_copy).not.toHaveBeenCalled();
    else if (outcome !== "linked") expect(budget.resolve_screen_copy.mock.calls.map(([, fits]) => fits)).toEqual([outcome === "ready" || outcome === "enough"]);
    else expect(budget.resolve_screen_copy_without_reference).toHaveBeenCalledOnce();
  });

test("screen copy reports distinguish refusals, missing samples and unknown budgets without path details", async () => {
  const checks = async (includeNetworkAddresses: boolean) => {
    const { events } = JSON.parse(await exportBrowserDebug({ includeNetworkAddresses }));
    return events.filter((entry: { scope: string; event: string }) =>
      entry.scope === "forwarding" && entry.event === "screen-copy-checked");
  };
  const before = (await checks(false)).length;
  const sample = { availableBps: 80, sentBps: 20, referenceCostBps: 50, costBps: null };
  for (const decision of [
    { ...sample, fits: true }, { ...sample, fits: false, availableBps: 60 },
    { ...sample, fits: null, availableBps: null, sentBps: 0 }, null, { fits: null, costBps: 71 },
  ]) {
    const linked = decision?.costBps === 71;
    const { apply, media, budget, plan } = fixture(true, linked ? undefined : null);
    if (decision) {
      budget.screen_copy_decision.mockReturnValue(JSON.stringify({
        ...decision, address: "192.0.2.57", flowId: "private-flow", nested: { path: "private-path" },
      }));
    } else media.senderRates.mockRejectedValueOnce(new Error("private-read 192.0.2.57"));
    if (linked) budget.resolve_screen_copy_without_reference.mockReturnValueOnce(true);
    else budget.resolve_screen_copy.mockReturnValueOnce(true);
    apply();
    await vi.advanceTimersByTimeAsync(RTC_STATS_SAMPLE_MS);
    plan.suspend();
  }
  for (const detailed of [false, true]) {
    const rows = (await checks(detailed)).slice(before);
    expect(rows.map((event: { details: unknown }) => event.details)).toStrictEqual([
      { outcome: "fits", availableBps: 80, sentBps: 20, costBps: 50, linked: false },
      { outcome: "insufficient", availableBps: 60, sentBps: 20, costBps: 50, linked: false },
      { outcome: "unknown", availableBps: null, sentBps: 0, costBps: 50, linked: false },
      { outcome: "no-sample", availableBps: null, sentBps: null, costBps: null, linked: false },
      { outcome: "unknown", availableBps: null, sentBps: null, costBps: 71, linked: true },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/private-|192[.]0[.]2[.]57/);
  }
});

/** A page in one room, with the real rules once `load` brings them. It receives a screen that two viewers want from it. */
function loadingPage(forwardingLimit: number) {
  const room = "room", me = crypto.randomUUID(), sharer = crypto.randomUUID(), user = crypto.randomUUID();
  const viewers = [crypto.randomUUID(), crypto.randomUUID()], screen = crypto.randomUUID(), voice = crypto.randomUUID(), own = crypto.randomUUID();
  const flow = (publicationId: string, inputFlowId: string | null) => ({ id: crypto.randomUUID(), publicationId, selected: true, inputFlowId });
  const received = flow(screen, null), microphone = flow(voice, null);
  const share = { roomId: room, userId: user, kind: "screen", paused: false, source: { kind: "screen", name: null }, title: null, audience: [] };
  const file = (upstream: string | null) => ({ roomId: room, messageSeq: 1, authorId: user, sourceId: upstream ?? me, upstream, downstream: [viewers[0]], receiving: false,
    attachment: { id: crypto.randomUUID(), name: "file", size: 1, mediaType: "application/octet-stream", sha256: "0".repeat(64) } });
  const state = {
    channel: { id: crypto.randomUUID(), name: "Friends", icon: "couch", ownerId: null, roomCreationPolicy: "ordinary", askUnnamedMemberName: false, hostingMode: "lightweight", historyWindow: 1000, userCount: 1,
      rooms: [{ id: room, name: "Room", icon: "couch", creatorId: user, access: "public", hidden: false, hasPassword: false, voiceBitrate: 64000, relayCapacity: 4, can: ["read"],
        participantSessionIds: [me], lastMessageSeq: 0, fileActivity: [], available: true, reading: true, capabilities: { attachments: true },
        delivery: { hostSessionId: sharer, bindingId: crypto.randomUUID() } }] },
    users: [], sessions: [{ id: me, userId: user, online: true, ...PRODUCT_VERSION }], voice: [], subscriptions: [screen], watchActivities: [], watchSubscriptions: [], watchBytes: [], iceServers: [],
    publications: [{ ...share, id: screen, sessionId: sharer }, { ...share, id: own, sessionId: me }, { id: voice, roomId: room, sessionId: me, userId: user, kind: "voice", paused: false, audience: [] }],
    pairs: [{ id: crypto.randomUUID(), peerId: sharer, rooms: [room], incoming: [received], outgoing: [], canReceiveVideoLayers: false },
      ...viewers.map(peerId => ({ id: crypto.randomUUID(), peerId, rooms: [room], incoming: [], outgoing: [microphone, flow(screen, received.id), flow(own, null)], canReceiveVideoLayers: false }))],
    files: [file(sharer), file(null)],
  } as unknown as ChannelSnapshot;
  const page = { connection: "connected", budget: undefined as ForwardingBudget | undefined };
  const pictures = vi.fn(), files = vi.fn(), delivered = vi.fn(), commands: ChannelCommand[] = [];
  const plan = new ForwardingPlan({
    view: () => ({ connection: page.connection, sessionId: me, self: { id: user }, forwardingLimit }), snapshot: () => state, closed: () => false,
    app: () => undefined, forwardingBudget: () => page.budget, limitedCopies: () => undefined,
    media: () => ({ update: (_id: string, { pairs }: ChannelSnapshot) => pictures(pairs.map(pair => pair.outgoing.map(value => value.publicationId))),
      senderRates: async () => null, videoSendSamples: () => new Set() }),
    delivery: () => ({ update: delivered }), attachments: () => ({ update: (_id: string, _identity: unknown, plans: ChannelSnapshot["files"]) => files(plans.map(value => value.downstream)) }),
    send: (command: ChannelCommand) => commands.push(command), write: (command: ChannelCommand) => commands.push(command), planned() {}, patch() {},
  } as unknown as ForwardingPlanPort);
  return { plan, page, state, pictures, files, delivered, commands, screen, voice, viewers, apply: () => plan.apply(me, state, user),
    load() { page.budget = new ForwardingBudget(); plan.rulesLoaded(); } };
}

test("the WASM plan separates refusals from capacity requests and respects revoked read access", () => {
  const { state, screen } = loadingPage(0);
  const [room] = state.channel.rooms, [file, own] = state.files;
  const [source, viewer] = state.pairs;
  state.pairs = [source, viewer];
  const relay = viewer.outgoing.find(flow => flow.publicationId === screen)!;
  const budget = new ForwardingBudget();
  const apply = () => JSON.parse(budget.apply(0, state.sessions[0].id, JSON.stringify(state), true));
  try {
    const result = apply();
    expect(result).toStrictEqual({
      snapshot: {
        pairs: [source, { ...viewer, outgoing: viewer.outgoing.filter(flow => flow !== relay) }],
        files: [{ ...file, downstream: [] }, own], watchBytes: [],
      },
      commands: [
        { type: "flow_state", state: "failed", pairId: viewer.id, flowId: relay.id },
        { type: "byte_branch_refused", roomId: room.id, downstreamId: viewer.peerId,
          target: { kind: "file", messageSeq: file.messageSeq, attachmentId: file.attachment.id, sourceId: file.sourceId } },
      ],
      capacity: [{ type: "relay_capacity", roomId: room.id, capacity: 0, requestId: expect.any(String) }],
      pending: null, pendingReference: null,
    });
    budget.capacity_reply(result.capacity[0].requestId);
    room.can = [];
    expect(apply()).toMatchObject({ commands: [], capacity: [] });
  } finally { budget.free(); }
});

test.each([true, false])("a plan that arrives before the runtime is held and applied once under the budget it brings (still connected: %s)", still => {
  const { plan, page, pictures, files, delivered, commands, screen, voice, viewers, apply, load } = loadingPage(1);
  plan.admit("me", false);
  apply();
  // Nothing is passed on and no screen copy starts, yet nobody hears a refusal and the person's own voice goes out.
  expect(pictures.mock.lastCall).toEqual([[[], [voice], [voice]]]);
  expect(files.mock.lastCall).toEqual([[[], [viewers[0]]]]);
  expect(commands.filter(command => command.type !== "relay_capacity")).toEqual([]);

  if (!still) page.connection = "reconnecting";
  load();
  if (!still) {
    expect(pictures).toHaveBeenCalledOnce();
    page.connection = "connected";
    plan.admit("me", true);
    apply();
  }
  expect(pictures).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledTimes(2);
  // The limit of one admits one viewer, and only now is the other told.
  const passedOn = pictures.mock.lastCall![0].slice(1).map((sent: string[]) => sent.includes(screen));
  expect(passedOn.toSorted()).toEqual([false, true]);
  expect(pictures.mock.lastCall![0].slice(1).every((sent: string[]) => sent.includes(voice))).toBe(true);
  expect(files.mock.lastCall).toEqual([[[viewers[0]], [viewers[0]]]]);
  expect(commands.filter(command => command.type === "relay_capacity")).toMatchObject([{ capacity: 0 }, { capacity: 1 }]);
  expect(commands.filter(command => command.type === "flow_state")).toMatchObject([{ state: "failed" }]);
  plan.release(false);
});

test.each([
  ["Auto", true, -1, null], ["Auto", false, -1, null], ["2", true, 2, 2], ["2", false, 2, 2], ["0", true, 0, 0],
] as const)("a page offers its rooms no capacity until its budget restores the person's limit (%s, room answered first: %s)", (_, answered, limit, restored) => {
  const { plan, page, state, commands, apply, load } = loadingPage(limit);
  const [joined] = state.channel.rooms, copy = (id: string, change: Partial<typeof joined>) =>
    ({ ...joined, id, delivery: { ...joined.delivery!, bindingId: crypto.randomUUID() }, ...change });
  state.channel.rooms.push(copy("left", { reading: false, participantSessionIds: [] }), copy("offline", { available: false }), copy("unreadable", { can: [] }));
  const sent = () => commands.flatMap(command => command.type === "relay_capacity" ? [{ room: command.roomId, capacity: command.capacity }] : []);
  const zero = { room: "room", capacity: 0 };
  // The room's answer reaches this page as its own row, then as the reply to its request.
  const answer = () => {
    const last = commands.findLast(command => command.type === "relay_capacity")!;
    joined.relayOverride = last.capacity;
    apply();
    plan.capacityReply((last as unknown as { requestId: string }).requestId);
  };
  plan.admit("me", false);
  apply();
  expect(sent()).toEqual([zero]);

  if (answered) {
    answer();
    page.connection = "reconnecting";
    apply();
    page.connection = "connected";
    plan.admit("me", true);
    apply();
    expect(sent()).toEqual([zero]);
    load();
  } else {
    load();
    // The zero is still on its way: the room takes it before anything the budget sends.
    const overtaken = commands.find(command => command.type === "relay_capacity")!;
    joined.relayOverride = 0;
    apply();
    plan.capacityReply((overtaken as unknown as { requestId: string }).requestId);
  }
  expect(sent()).toEqual(restored === 0 ? [zero] : [zero, { room: "room", capacity: restored }]);
  answer();
  apply();
  expect(joined.relayOverride).toBe(restored);
  expect(sent()).toHaveLength(restored === 0 ? 1 : 2);
  plan.release(false);
});

test("loading reports one zero per binding, even across a burst of snapshots", () => {
  const { plan, page, commands, state, apply } = loadingPage(2);
  const room = state.channel.rooms[0];
  const zeros = () => commands.filter(command => command.type === "relay_capacity" && command.capacity === 0);
  const answer = (index: number) => plan.capacityReply((zeros()[index] as unknown as { requestId: string }).requestId);
  const burst = () => { for (let i = 0; i < 100; i++) apply(); };
  plan.admit("me", false);
  burst();
  expect(zeros()).toHaveLength(1);
  room.delivery = { ...room.delivery!, bindingId: crypto.randomUUID() };
  apply();
  answer(0);
  burst();
  expect(zeros()).toHaveLength(2);
  // A failed request leaves the old override. Retry only on a later plan.
  answer(1);
  expect(zeros()).toHaveLength(2);
  burst();
  expect(zeros()).toHaveLength(3);
  page.connection = "reconnecting";
  plan.suspend();
  burst();
  expect(zeros()).toHaveLength(3);
  page.connection = "connected";
  plan.admit("me", true);
  burst();
  expect(zeros()).toHaveLength(4);
  room.relayOverride = 0;
  answer(3);
  burst();
  expect(zeros()).toHaveLength(4);
  room.relayOverride = null;
  burst();
  expect(zeros()).toHaveLength(5);
  plan.release(true);
  plan.admit("me", false);
  burst();
  expect(zeros()).toHaveLength(6);
  plan.release(false);
});

test.each([-1, 0, 2])("loading zero overtaken by the real budget restores limit %s after the room applies it", limit => {
  const { plan, state, commands, apply, load, pictures, voice } = loadingPage(limit);
  const room = state.channel.rooms[0];
  room.relayOverride = limit < 0 ? null : limit;
  const sent = () => commands.flatMap(command => command.type === "relay_capacity" ? [command.capacity] : []);
  const burst = () => { for (let i = 0; i < 100; i++) apply(); };
  plan.admit("me", false);
  burst();
  expect(pictures.mock.calls.every(([pairs]) => pairs.slice(1).every((ids: string[]) => ids.length === 1 && ids[0] === voice))).toBe(true);
  expect(sent()).toEqual(limit === 0 ? [] : [0]);
  const zero = commands.find(command => command.type === "relay_capacity") as unknown as { requestId: string } | undefined;
  load();
  burst();
  if (zero) {
    room.relayOverride = 0;
    apply();
    plan.capacityReply(zero.requestId);
    burst();
    expect(sent()).toEqual([0, limit < 0 ? null : limit]);
  } else expect(sent()).toEqual([]);
  plan.release(false);
});
