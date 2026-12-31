import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { freePort, freeUdpPort } from "./acceptance-udp-port.mjs";
import { ChannelEventDecoder, checkDomainVersion, DomainVersionMismatch, eventSchema } from "../../src/client/channel/protocol.ts";
import { productVersion } from "../../scripts/release-version.mjs";

const endpoint = process.env.CHANNEL_WS_URL ?? "ws://127.0.0.1:8787/channel";
const origin = process.env.CHANNEL_UI_ORIGIN ?? "http://127.0.0.1:8790";
assert(["127.0.0.1", "localhost"].includes(new URL(endpoint).hostname), "Checks only target loopback");
const ownerKey = process.env.PIIK_OWNER_KEY;
const version = productVersion(process.env.PIIK_BUILD_VERSION);
assert(ownerKey, "Set PIIK_OWNER_KEY to the local server's owner bootstrap key");
// The protocol-only sources explicitly declare the accepted 720p30 ceiling.
const videoSettings = { ceiling: { resolution: { width: 1280, height: 720 }, maxFramerate: 30, maxBitrate: 3_000_000 }, degradationPreference: 'balanced' };
const source = { kind: "screen", name: null };

async function connect(t, join = {}, server = { endpoint, origin }) {
  const socket = new WebSocket(server.endpoint, { origin: server.origin });
  const decoder = new ChannelEventDecoder();
  const inbox = [], waiters = [], signals = [];
  const recent = [];
  let closeCode;
  socket.on("close", code => { closeCode = code; });
  socket.on("message", bytes => {
    const raw = JSON.parse(bytes.toString());
    if (raw.type === "signal") signals.push(raw);
    let event;
    try {
      checkDomainVersion(raw, { ...version, ...join });
      event = decoder.decode(raw, bytes.byteLength);
    } catch (error) {
      if (!(error instanceof DomainVersionMismatch) || raw.type !== "incompatible_version") throw error;
      event = raw;
    }
    if (!event) return;
    if (join.canPrepareUdp && event.type === "state") event.wirePairs = raw.state.pairs;
    if (["welcome", "state"].includes(raw.type))
      assert(raw.state.users.every(user => !Object.hasOwn(user, "avatar")), "live summaries keep avatars in the profile path");
    recent.push({ type: event.type,
      ...(event.type === "error" ? { code: event.code } : {}),
      ...(event.type === "reply" ? { result: event.result.type, code: event.result.code } : {}),
      ...(["welcome", "state"].includes(event.type) ? { rooms: event.state.channel.rooms.map(room => ({ id: room.id, available: room.available })) } : {}),
    });
    if (recent.length > 16) recent.shift();
    const index = waiters.findIndex(waiter => waiter.predicate(event));
    if (index < 0) inbox.push(event);
    else {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timer); waiter.resolve(event);
    }
  });
  const wait = (predicate, description) => {
    const index = inbox.findIndex(predicate);
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1);
        const queued = {};
        for (const event of inbox) queued[event.type] = (queued[event.type] ?? 0) + 1;
        reject(new Error(`Waiting for ${description}; ${JSON.stringify({ socket: socket.readyState, closeCode, queued, recent })}`));
      }, 5000) };
      waiters.push(waiter);
    });
  };
  t.after(() => { socket.terminate(); for (const waiter of waiters) clearTimeout(waiter.timer); });
  await once(socket, "open");
  const client = { socket, wait, signals,
    async request(command) {
      const requestId = randomUUID();
      const response = wait(event => event.type === "reply" && event.requestId === requestId, command.type);
      socket.send(JSON.stringify({ ...command, requestId }));
      const event = await response;
      if (event.result.type === "error") console.error("Protocol " + command.type + ": " + event.result.code);
      return event;
    },
  };
  socket.send(JSON.stringify({ type: "join", canUsePeerTransport: true, ...version, name: "Protocol check", ...join }));
  client.welcome = await wait(event => ["welcome", "error", "incompatible_version"].includes(event.type), "join result");
  return client;
}

test("Native preparation Begin stays on its authorized pair and leaves ordinary signaling available", { timeout: 30_000 }, async t => {
  // Only this contract case enables preparation; its configured destinations are owned loopback sockets.
  // They do not answer STUN. This checks Domain signaling authority, not UDP reachability.
  const directory = await mkdtemp(join(tmpdir(), "piik-preparation-protocol-"));
  const destinations = [], clients = [];
  let processHandle, exited;
  t.after(async () => {
    for (const client of clients) client.socket.terminate();
    if (processHandle && processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill();
    if (exited) await exited;
    for (const socket of destinations) await new Promise(resolve => socket.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  for (const address of ["127.0.0.1", "127.0.0.2", "127.0.0.3"]) {
    const socket = createSocket("udp4");
    destinations.push(socket);
    const listening = once(socket, "listening");
    socket.bind(0, address);
    await listening;
  }
  const port = await freePort(), local = `http://127.0.0.1:${port}`;
  const server = { endpoint: `ws://127.0.0.1:${port}/channel`, origin: local };
  assert(process.env.CHANNEL_EXECUTABLE, "The protocol runner supplies its matching Server executable");
  processHandle = spawn(process.env.CHANNEL_EXECUTABLE, [], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PIIK_BIND_ADDRESS: "127.0.0.1", PIIK_PORT: String(port),
      PIIK_UDP_PORT: String(await freeUdpPort()), PIIK_WEB_ORIGIN: local,
      PIIK_DATA_DIR: directory, PIIK_OWNER_KEY: randomUUID(),
      PIIK_ICE_SERVERS: JSON.stringify([{ urls: destinations.map(socket => {
        const address = socket.address(); return `stun:${address.address}:${address.port}`;
      }) }]),
    } });
  exited = once(processHandle, "exit");
  let output = "";
  processHandle.stdout.on("data", bytes => { output += bytes; });
  processHandle.stderr.on("data", bytes => { output += bytes; });
  const ready = AbortSignal.timeout(10_000);
  for (;;) {
    if (processHandle.exitCode !== null) throw new Error(output);
    if (await fetch(`${local}/healthz`, { signal: ready }).then(response => response.ok).catch(() => false)) break;
    ready.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const add = async options => { const client = await connect(t, options, server); clients.push(client); return client; };
  const first = await add({ canPrepareUdp: true, canReceiveVideoLayers: true });
  const second = await add({ canPrepareUdp: true, canReceiveVideoLayers: true });
  const outsider = await add({ canUsePeerTransport: false, canPrepareUdp: true });
  const browser = await add({});
  for (const client of [first, second, outsider, browser]) assert.equal(client.welcome.type, "welcome");
  for (const client of [first, second, browser]) {
    if (!client.welcome.state.channel.rooms.some(room => room.id === "living" && room.available))
      await client.wait(event => event.type === "state" && event.state.channel.rooms.some(room => room.id === "living" && room.available), "available room for preparation contract");
    assert.equal((await client.request({ type: "browse", roomId: "living", active: true })).result.type, "done");
  }
  const publicationId = randomUUID();
  assert.equal((await first.request({ type: "publish", publication: {
    id: publicationId, roomId: "living", kind: "screen", videoSettings, source,
  } })).result.type, "done");
  for (const viewer of [second, browser]) {
    assert.equal((await viewer.request({ type: "subscribe", publicationId, enabled: true })).result.type, "done");
  }
  let fenceSequence = 0;
  const fence = async client => {
    const name = `Protocol fence ${++fenceSequence}`;
    assert.equal((await client.request({ type: "set_profile", name })).result.type, "done");
    return client.wait(event => event.type === "state" && event.state.users.some(user => user.name === name), "ordered recipient fence");
  };
  const snapshot = await fence(first);
  const pair = snapshot.wirePairs.find(pair => pair.peerId === second.welcome.sessionId);
  assert(pair, "current pair between the two Native-capable endpoints");
  assert(pair.udpPreparation, "the Native pair has a current UDP preparation grant");
  const browserPair = (await fence(browser)).state.pairs.find(pair => pair.peerId === first.welcome.sessionId);
  assert(browserPair, "current ordinary Browser pair");
  const signal = (client, pairId, payload) => client.request({ type: "signal", pairId, payload });
  const [lower, higher] = first.welcome.sessionId < second.welcome.sessionId ? [first, second] : [second, first];
  for (const [from, to] of [[lower, higher], [higher, lower]]) {
    const before = to.signals.length;
    assert.equal((await signal(from, pair.id, { udp: { type: "begin" }, exchangeId: pair.udpPreparation })).result.type, "done");
    await fence(to);
    assert.deepEqual(to.signals.slice(before).filter(event => event.pairId === pair.id), [
      { type: "signal", pairId: pair.id, payload: { udp: { type: "begin" }, exchangeId: pair.udpPreparation } },
    ]);
  }
  for (const invalid of [{ udp: { type: "begin" }, exchangeId: pair.udpPreparation, resync: true },
    { udp: { type: "begin" }, description: { type: "offer", sdp: "fixture" }, exchangeId: randomUUID() }]) {
    assert.equal((await signal(first, pair.id, invalid)).result.code, "invalid_signal");
  }
  const secondBefore = second.signals.length;
  assert.equal((await signal(outsider, pair.id, { udp: { type: "begin" }, exchangeId: pair.udpPreparation })).result.type, "done");
  assert.equal((await signal(first, randomUUID(), { udp: { type: "begin" }, exchangeId: pair.udpPreparation })).result.type, "done");
  await fence(second);
  assert.equal(second.signals.length, secondBefore, "an outsider or an unknown pair cannot relay Begin");
  const browserBefore = browser.signals.length;
  assert.equal((await signal(first, browserPair.id, { udp: { type: "begin" }, exchangeId: pair.udpPreparation })).result.code, "invalid_signal");
  await fence(browser);
  assert.equal(browser.signals.length, browserBefore, "Browser capability does not grant Native preparation");

  const unknownBefore = second.signals.length;
  assert.equal((await signal(first, pair.id, { udp: { type: "future_step" }, exchangeId: pair.udpPreparation })).result.type, "done");
  await fence(second);
  assert.deepEqual(second.signals.slice(unknownBefore).filter(event => event.pairId === pair.id), [
    { type: "signal", pairId: pair.id, payload: { udp: { type: "unavailable" }, exchangeId: pair.udpPreparation } },
  ]);
  for (const [from, to, pairId] of [[first, second, pair.id], [first, browser, browserPair.id]]) {
    const before = to.signals.length;
    assert.equal((await signal(from, pairId, { resync: true })).result.type, "done");
    const after = await fence(to);
    assert.deepEqual(to.signals.slice(before).filter(event => event.pairId === pairId), [
      { type: "signal", pairId, payload: { resync: true } },
    ]);
    assert(after.state.pairs.some(current => current.id === pairId));
    assert.equal(to.socket.readyState, WebSocket.OPEN);
  }
  const retiredBefore = first.signals.length;
  assert.equal((await second.request({ type: "link_state", pairId: pair.id, state: "failed" })).result.type, "done");
  assert.equal((await signal(second, pair.id, { udp: { type: "begin" }, exchangeId: pair.udpPreparation })).result.type, "done");
  const retired = await fence(first);
  assert(!retired.state.pairs.some(current => current.id === pair.id));
  assert.equal(first.signals.slice(retiredBefore).filter(event => event.pairId === pair.id).length, 0,
    "a retired pair cannot forward Begin or recreate its transport lease");
});

test("the frontend accepts real cross-room publications and subscriptions", { timeout: 30_000 }, async t => {
  const clients = [];
  try {
    // The twentieth real participant is the Server hosting these rooms.
    for (let index = 0; index < 19; index++) clients.push(await connect(t, index === 0 ? { ownerKey } : {}));
    for (const client of clients) assert.equal(client.welcome.type, "welcome");
    const reader = clients[0];
    const state = reader.welcome.state.channel.rooms.length === 3 ? reader.welcome.state
      : (await reader.wait(event => event.type === "state" && event.state.channel.rooms.length === 3, "Server rooms registered")).state;
    const rooms = state.channel.rooms;
    assert.equal(rooms.length, 3);
    assert.equal(state.channel.hostingMode, "lightweight");
    assert.equal(state.channel.roomCreationPolicy, "ordinary");
    assert.deepEqual([...state.channel.managedRoomIds].sort(), rooms.map(room => room.id).sort());
    assert.deepEqual(clients[1].welcome.state.channel.managedRoomIds, []);
    for (const room of rooms) for (const client of clients) {
      assert.equal((await client.request({ type: "voice", roomId: room.id, joined: true, muted: false, deafened: false })).result.type, "done");
      for (const kind of ["screen", "voice"]) {
        const publicationId = randomUUID();
        assert.equal((await client.request({ type: "publish", publication: { id: publicationId, roomId: room.id, kind,
          ...(kind === "screen" ? { videoSettings, source } : {}) } })).result.type, "done");
        if (client !== reader && kind === "screen") assert.equal((await reader.request({ type: "subscribe", publicationId, enabled: true })).result.type, "done");
      }
    }
    const event = await reader.wait(event => event.type === "state" && event.state.publications.length === clients.length * rooms.length * 2
      && event.state.subscriptions.length === (clients.length - 1) * rooms.length * 2, "three rooms with independent activity");
    assert.equal(event.state.voice.length, clients.length * rooms.length);
    const parsed = eventSchema.safeParse(event);
    assert(parsed.success, JSON.stringify(parsed.error?.issues));
    const negotiated = eventSchema.safeParse({ type: "signal", pairId: randomUUID(),
      payload: { tracks: event.state.pairs.flatMap(pair => pair.incoming).map(flow => ({ flowId: flow.id, streamId: randomUUID() })) } });
    assert(negotiated.success, JSON.stringify(negotiated.error?.issues));
  } finally {
    // Leave immediately so the following protocol cases have the same endpoint budget.
    for (const client of clients) if (client.socket.readyState === WebSocket.OPEN) await client.request({ type: "leave" });
  }
});

test("authenticated users, conversation and selective source ownership", { timeout: 30_000 }, async t => {
  const incompatible = await connect(t, { major: (version.major ^ 1) >>> 0 });
  assert.deepEqual(incompatible.welcome, { type: "incompatible_version", ...version });
  const owner = await connect(t, { ownerKey, name: "Owner check" });
  const friend = await connect(t, { name: "Friend check" });
  const other = await connect(t, { name: "Other check" });
  for (const client of [owner, friend, other]) assert.equal(client.welcome.type, "welcome");
  const state = owner.welcome.state;
  assert(Number.isSafeInteger(state.channel.historyWindow) && state.channel.historyWindow > 0);
  const ownerSession = state.sessions.find(session => session.id === owner.welcome.sessionId);
  assert.equal(ownerSession.userId, state.channel.ownerId);
  assert.notEqual(friend.welcome.sessionId, other.welcome.sessionId);
  const friendUser = friend.welcome.state.sessions.find(session => session.id === friend.welcome.sessionId).userId;
  const avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
  assert.equal((await friend.request({ type: "set_profile", name: "Friend check", avatar })).result.type, "done");
  const updated = await other.wait(event => event.type === "state" && event.state.users.some(user => user.id === friendUser
    && user.version !== friend.welcome.selfProfile.version), "profile version broadcast");
  const profile = (await other.request({ type: "profiles", ids: [friendUser] })).result.profiles[0];
  assert.equal(profile.avatar, avatar);
  assert.equal(profile.version, updated.state.users.find(user => user.id === friendUser).version);
  const roomId = state.channel.rooms[0].id;
  if (!state.channel.rooms[0].available) await owner.wait(event => event.type === "state"
    && event.state.channel.rooms.some(room => room.id === roomId && room.available), "Server room host available after cleanup");
  for (const client of [owner, friend, other]) assert.equal((await client.request({ type: "browse", roomId, active: true })).result.type, "done");
  const text = `prototype-check-${randomUUID()}`;
  const nonce = randomUUID();
  assert.equal((await friend.request({ type: "chat", roomId, text, nonce })).result.type, "error",
    "the domain cannot execute a room's conversation");
  const attacker = await connect(t, { name: "Spoof check" });
  const rejected = Promise.race([
    attacker.wait(event => event.type === "error", "spoof rejection"),
    once(attacker.socket, "close"),
  ]);
  attacker.socket.send(JSON.stringify({ type: "chat", roomId, text: "forged", nonce: randomUUID(), userId: state.channel.ownerId }));
  await rejected;
  attacker.socket.close();

  const publicationId = randomUUID();
  assert.equal((await friend.request({ type: "publish", publication: { id: publicationId, roomId, kind: "screen", videoSettings, source } })).result.type, "done");
  const initial = await other.wait(event => event.type === "state"
    && event.state.publications.some(publication => publication.id === publicationId), "new screen publication");
  const screen = initial.state.publications.find(publication => publication.id === publicationId);
  assert.equal(Object.hasOwn(screen, "directLimit"), false);
  assert.equal((await other.request({ type: "set_screen_direct_limit", publicationId, limit: 1 })).result.type, "error");
  assert.equal((await friend.request({ type: "set_screen_direct_limit", publicationId, limit: 0 })).result.code, "invalid_relay_capacity");
  assert.equal((await friend.request({ type: "set_screen_direct_limit", publicationId, limit: 24 })).result.type, "done");
  await other.wait(event => event.type === "state"
    && event.state.publications.some(publication => publication.id === publicationId && publication.directLimit === 24),
  "explicit screen source limit");
  assert.equal((await friend.request({ type: "set_screen_direct_limit", publicationId, limit: null })).result.type, "done");
  await other.wait(event => event.type === "state"
    && event.state.publications.some(publication => publication.id === publicationId && !Object.hasOwn(publication, "directLimit")),
  "screen source limit restored to room default");
  assert.equal((await other.request({ type: "unpublish", publicationId })).result.type, "error");
  assert.equal((await other.request({ type: "subscribe", publicationId, enabled: true })).result.type, "done");
  const assigned = await other.wait(event => event.type === "state" && event.state.subscriptions.includes(publicationId)
    && event.state.pairs.some(pair => pair.peerId === friend.welcome.sessionId), "assigned source pair");
  const pairId = assigned.state.pairs.find(pair => pair.peerId === friend.welcome.sessionId).id;
  const connected = { type: "link_state", pairId, state: "connected" };
  assert.equal((await other.request(connected)).result.type, "done");
  // A profile broadcast gives the viewer a fresh snapshot after its one-sided report.
  assert.equal((await other.request({ type: "set_profile", name: "Viewer link check" })).result.type, "done");
  const oneSided = await other.wait(event => event.type === "state"
    && event.state.users.some(user => user.name === "Viewer link check"), "single-ended link snapshot");
  assert(oneSided.state.pairs.every(pair => !pair.incoming.some(flow => flow.publicationId === publicationId)));
  assert.equal((await friend.request(connected)).result.type, "done");
  const routed = await other.wait(event => event.type === "state" && event.state.pairs.some(pair => pair.incoming.some(flow => flow.publicationId === publicationId)), "admitted subscription");
  assert.equal(routed.state.users.find(user => user.id === friendUser).version, profile.version);
  assert(routed.state.pairs.every(pair => pair.peerId !== other.welcome.sessionId));
  assert.equal((await owner.request({ type: "signal", pairId: randomUUID(), payload: { resync: true } })).result.type, "done",
    "an unknown or retired pair cannot restore its transport lease");
  const sourcePair = routed.state.pairs.find(pair => pair.incoming.some(flow => flow.publicationId === publicationId));
  assert.equal(sourcePair.id, pairId);
  assert(sourcePair.incoming.some(flow => flow.publicationId === publicationId && flow.selected));
  // A description needs its exchangeId, even on the caller's admitted pair.
  const malformed = await other.request({ type: "signal", pairId: sourcePair.id, payload: { description: { type: "offer", sdp: "invalid" } } });
  assert.equal(malformed.result.type, "error");
  assert.equal(malformed.result.code, "invalid_signal");
  assert.equal((await friend.request({ type: "unpublish", publicationId })).result.type, "done");
  await other.wait(event => event.type === "state" && !event.state.publications.some(publication => publication.id === publicationId)
    && event.state.pairs.every(pair => !pair.incoming.some(flow => flow.publicationId === publicationId)), "source retirement");

  const disconnected = once(friend.socket, "close");
  friend.socket.close();
  await disconnected;
  const resumed = await connect(t, { credential: friend.welcome.credential, sessionId: friend.welcome.sessionId });
  assert.equal(resumed.welcome.type, "welcome");
  assert.equal(resumed.welcome.sessionId, friend.welcome.sessionId, "a transient disconnect resumes the same endpoint");

  const returning = await connect(t, { credential: friend.welcome.credential, name: "Returning friend" });
  assert.equal(returning.welcome.type, "welcome");
  const returningUser = returning.welcome.state.sessions.find(session => session.id === returning.welcome.sessionId).userId;
  assert.equal(returningUser, friendUser);
  assert.notEqual(returning.welcome.sessionId, friend.welcome.sessionId, "another page is another endpoint");
  assert.equal((await returning.request({ type: "browse", roomId, active: true })).result.type, "done");
  assert.equal((await returning.request({ type: "history", roomId })).result.type, "error",
    "history requires a conversation addressed to the actual room host");

  const stolen = await connect(t, { credential: other.welcome.credential, sessionId: friend.welcome.sessionId });
  if (stolen.welcome.type === "welcome") {
    assert.notEqual(stolen.welcome.sessionId, friend.welcome.sessionId, "another user cannot resume the victim's session");
  } else assert.equal(stolen.welcome.type, "error");

  const ordinary = await connect(t);
  assert.equal(ordinary.welcome.type, "welcome", "opening the site needs no domain invitation");
});


test("Server-owned private invitations admit new users, conceal content and revoke room grants", { timeout: 30_000 }, async t => {
  const creator = await connect(t, { ownerKey });
  const outsider = await connect(t);
  const roomId = "studio";
  if (!creator.welcome.state.channel.rooms.some(room => room.id === roomId && room.available)) await creator.wait(event => event.type === "state"
    && event.state.channel.rooms.some(room => room.id === roomId && room.available), "Server room host available for management");
  assert.equal((await creator.request({ type: "update_room", roomId, name: "Private check", icon: "couch", access: "private", hidden: true, password: "test-room-password" })).result.type, "done");
  const concealed = await outsider.wait(event => event.type === "state" && !event.state.channel.rooms.some(room => room.id === roomId), "hidden room excluded");
  assert(!concealed.state.publications.some(p => p.roomId === roomId));
  assert.equal((await outsider.request({ type: "browse", roomId, active: true })).result.type, "error");
  assert.equal((await outsider.request({ type: "enter_room", roomId, password: "wrong" })).result.type, "error");
  const invitation = await creator.request({ type: "room_invite", roomId });
  assert.equal(invitation.result.type, "invite");
  assert.equal(typeof invitation.requestId, "string");
  const guest = await connect(t);
  assert.equal(guest.welcome.type, "welcome");
  assert.equal((await guest.request({ type: "enter_room", roomId, inviteKey: invitation.result.key })).result.type, "done");
  await guest.wait(event => event.type === "state" && event.state.channel.rooms.some(room => room.id === roomId && room.can.includes("read")), "private room grant after site Welcome");
  const guestUser = guest.welcome.state.sessions.find(session => session.id === guest.welcome.sessionId).userId;
  const privatePublication = randomUUID();
  assert.equal((await creator.request({ type: "publish", publication: { id: privatePublication, roomId, kind: "screen", videoSettings, source } })).result.type, "done");
  assert.equal((await outsider.request({ type: "subscribe", publicationId: privatePublication, enabled: true })).result.type, "error");
  assert.equal((await guest.request({ type: "subscribe", publicationId: privatePublication, enabled: true })).result.type, "done");
  assert.equal((await guest.request({ type: "browse", roomId, active: true })).result.type, "done");
  assert.equal((await creator.request({ type: "revoke_room_access", roomId, userId: guestUser })).result.type, "done");
  const revoked = await guest.wait(event => event.type === "state" && !event.state.channel.rooms.some(room => room.id === roomId), "private grant revoked");
  assert(!revoked.state.publications.some(p => p.id === privatePublication));
  assert(revoked.state.pairs.every(pair => !pair.incoming.some(flow => flow.publicationId === privatePublication) && !pair.outgoing.some(flow => flow.publicationId === privatePublication)));
  assert.equal((await guest.request({ type: "history", roomId })).result.type, "error");
  assert.equal((await creator.request({ type: "unpublish", publicationId: privatePublication })).result.type, "done");
  assert.equal((await creator.request({ type: "update_room", roomId, name: "Studio", icon: "couch", access: "public", hidden: false })).result.type, "done");
});

test("lightweight room creation, liveness and another join settle before cancellation", { timeout: 30_000 }, async t => {
  const owner = await connect(t, { ownerKey });
  assert.equal(owner.welcome.type, "welcome");
  assert.equal(owner.welcome.major, version.major);
  assert.equal(owner.welcome.minor, version.minor);
  const existing = owner.welcome.state.channel.rooms.find(room => room.available)
    ?? (await owner.wait(event => event.type === "state" && event.state.channel.rooms.some(room => room.available),
      "registered fixture room")).state.channel.rooms.find(room => room.available);
  // The page can probe while creation is outstanding. A different socket
  // must still join, and the creator must receive both correlated replies.
  const [reservation, probe, visitor] = await Promise.all([
    owner.request({ type: "create_room", room: {
      name: "Cancelled reservation", icon: "couch", access: "private", hidden: true,
    } }),
    owner.request({ type: "profiles", ids: [] }),
    connect(t),
  ]);
  assert.equal(reservation.result.type, "room_created");
  assert.equal(probe.result.type, "profiles");
  assert.deepEqual(probe.result.profiles, []);
  assert.equal(visitor.welcome.type, "welcome");
  assert(!visitor.welcome.state.channel.rooms.some(room => room.id === reservation.result.room.id));
  assert.equal((await visitor.request({ type: "profiles", ids: [] })).result.type, "profiles");
  assert.equal((await owner.request({ type: "cancel_room_creation", roomId: reservation.result.room.id })).result.type, "done");
  assert.equal((await owner.request({ type: "cancel_room_creation", roomId: existing.id })).result.type, "done");
  assert.equal((await owner.request({ type: "browse", roomId: existing.id, active: true })).result.type, "done");
  assert.equal((await owner.request({ type: "leave" })).result.type, "done");
});

test("a full join opts into directory pages by capability, and future flow notices stay silent", { timeout: 30_000 }, async t => {
  const inline = await connect(t, { ownerKey, minor: version.minor + 1 });
  const paged = await connect(t, { ownerKey, minor: 2, canPageRoomRemovals: true, canForwardStrictVideo: true });
  const baseline = inline.welcome.state.channel;
  assert.equal(baseline.removableRoomCount, undefined);
  assert.equal(paged.welcome.state.channel.removableRoomCount, baseline.removableRooms.length);
  const page = (await paged.request({ type: "removable_rooms" })).result;
  const sorted = [...baseline.removableRooms].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  assert.deepEqual(page, {
    type: "removable_rooms", rooms: sorted.slice(0, 32), nextCursor: sorted.length > 32 ? sorted[31].id : null,
  });

  const report = { type: "flow_state", pairId: randomUUID(), flowId: randomUUID(), state: "future_state" };
  const replies = [];
  inline.socket.on("message", bytes => {
    const event = JSON.parse(bytes.toString());
    if (event.type === "reply" || event.type === "error") replies.push(event.requestId);
  });
  // The next two correlated replies fence the notification without a timer.
  inline.socket.send(JSON.stringify(report));
  const rejected = await inline.request(report);
  assert.equal(rejected.result.type, "error");
  assert.equal(rejected.result.code, "unsupported");
  const fence = await inline.request({ type: "profiles", ids: [] });
  assert.equal(fence.result.type, "profiles");
  assert.deepEqual(replies, [rejected.requestId, fence.requestId]);
});

test("Node text participant updates its own saved profile", { timeout: 20_000 }, async t => {
  const { TextParticipant } = await import("../browser/node/text-participant.ts");
  const reader = await connect(t, { name: "Profile reader" });
  assert.equal(reader.welcome.type, "welcome");
  const bot = new TextParticipant({ url: endpoint, origin, name: "Initial name" });
  t.after(() => bot.stop());
  const avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
  await bot.connect();
  const { userId } = bot.summary();
  const getProfile = async () => {
    const reply = await reader.request({ type: "profiles", ids: [userId] });
    assert.equal(reply.result.type, "profiles");
    assert.equal(reply.result.profiles[0]?.id, userId);
    return reply.result.profiles[0];
  };
  const initial = await getProfile();
  assert.equal(initial.name, "Initial name");

  await bot.setProfile({ name: "Piika", avatar });
  const updated = await getProfile();
  assert.equal(updated.name, "Piika");
  assert.equal(updated.avatar, avatar);
  assert.notEqual(updated.version, initial.version);

  await bot.setProfile({ name: "Piika Support" });
  const renamed = await getProfile();
  assert.equal(renamed.name, "Piika Support");
  assert.equal(renamed.avatar, avatar);
  await assert.rejects(bot.setProfile({ name: "Rejected change", avatar: "invalid" }), /invalid_request/);
  assert.deepEqual(await getProfile(), renamed);

  await bot.reconnect();
  assert.equal(bot.summary().userId, userId);
  assert.deepEqual(await getProfile(), renamed);

  await bot.setProfile({ avatar: null });
  const cleared = await getProfile();
  assert.equal(cleared.name, renamed.name);
  assert.equal(cleared.avatar, null);
  assert.notEqual(cleared.version, renamed.version);
});
