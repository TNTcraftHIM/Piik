// node compare.mjs <wasm-bindgen web pkg> <range KiB> <maximum reserved KiB> <expected sha256 of wasm>
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const [pkg, rangeKiB, budgetKiB, expectedHash] = process.argv.slice(2);
const range = Number(rangeKiB) * 1024;
const budget = Number(budgetKiB) * 1024;
assert([65536, 262144].includes(range) && [65536, 262144].includes(budget) && range <= budget);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const wasm = await readFile(join(pkg, "piik_channel_browser_bg.wasm"));
assert.equal(hash(wasm), expectedHash?.toLowerCase(), "artifact fingerprint");
const { initSync, FileDelivery } = await import(pathToFileURL(resolve(pkg, "piik_channel_browser.js")));
initSync({ module: wasm });

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const room = "pipeline";
const key = JSON.stringify({ roomId: room, messageSeq: 1, attachmentId: id(99) });
const bytes = Buffer.alloc(16 * 1024 * 1024 + 17);
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
const blob = new Blob([bytes]);
const attachment = { id: id(99), name: "fixture.bin", mediaType: "application/octet-stream",
  size: bytes.length, sha256: hash(bytes) };

async function compare(relayed, receivers, rttMs, slowWrites) {
  const source = id(1), relay = id(2);
  const leaves = Array.from({ length: receivers }, (_, i) => id(3+i));
  const ids = [source, ...(relayed ? [relay] : []), ...leaves];
  const cores = new Map(ids.map(n => [n, new FileDelivery(n)]));
  const grants = JSON.stringify(ids.map(n => [n, [room]]));
  const stats = new Map(leaves.map(n => [n, {
    ranges: new Map(), sink: Buffer.alloc(bytes.length), committed: 0, reservedPeak: 0,
    arrivedUnwrittenPeak: 0, completeUnwrittenPeak: 0, aheadOfCursorPeak: 0,
    start: 0, first: null, finish: null
  }]));
  let now = 0, serial = 0, reads = 0, chunks = 0, busy = 0, pendingFrames = 0, peakFrames = 0;
  const queue = [], wire = new Map();
  const oneWay = rttMs * 1000 / (relayed ? 4 : 2);
  function schedule(at, run) { queue.push({ at, serial: ++serial, run }); }
  function observe(state) {
    let reserved = 0, arrived = 0, complete = 0, ahead = 0;
    for (const [offset, r] of state.ranges) {
      reserved += r.length; arrived += r.arrived;
      if (r.arrived === r.length) {
        complete += r.length;
        if (offset > state.committed) ahead += r.length;
      }
    }
    state.reservedPeak = Math.max(state.reservedPeak, reserved);
    state.arrivedUnwrittenPeak = Math.max(state.arrivedUnwrittenPeak, arrived);
    state.completeUnwrittenPeak = Math.max(state.completeUnwrittenPeak, complete);
    state.aheadOfCursorPeak = Math.max(state.aheadOfCursorPeak, ahead);
    assert(reserved <= budget, "outstanding + arrived + unacknowledged write exceeds configured budget");
  }
  function deliver(from, effects) {
    const state = stats.get(from);
    for (const e of effects) {
      switch (e.type) {
        case "send_control": {
          const c = e.control;
          if (c.type === "pull" && state) {
            assert(!state.ranges.has(c.offset), "duplicate reservation");
            state.ranges.set(c.offset, {length: Math.min(range, bytes.length-c.offset), arrived: 0});
            observe(state);
          }
          if (c.code === "file_transfer_busy") busy++;
          const serialized = JSON.stringify(c);
          schedule(now + oneWay, () => deliver(e.peer, cores.get(e.peer).control(from, serialized, BigInt(Math.floor(now/1000)))));
          break;
        }
        case "read": {
          assert.equal(e.length, Math.min(range, bytes.length-e.offset), "configured range vs emitted read");
          reads++;
          // Deliberately delay the first source read to expose bounded out-of-order retention.
          const delay = e.offset === 0 ? 40_000 : 500;
          schedule(now + delay, async () => {
            const slice = new Uint8Array(await blob.slice(e.offset, e.offset + e.length).arrayBuffer());
            deliver(from, cores.get(from).read_result(key, BigInt(e.offset), e.requestId, slice));
          });
          break;
        }
        case "send_chunk": {
          const lane = from + e.peer;
          const end = Math.max(now, wire.get(lane) ?? 0) + Math.ceil(e.frame.length * 8 / 100);
          wire.set(lane, end); chunks++; pendingFrames++; peakFrames = Math.max(peakFrames, pendingFrames);
          schedule(end + oneWay, () => {
            pendingFrames--;
            const sink = stats.get(e.peer);
            if (sink) {
              const r = sink.ranges.get(e.offset);
              assert(r, "frame arrived without a reserved range");
              const headerLen = e.frame[0] * 256 + e.frame[1];
              r.arrived += e.frame.length - 2 - headerLen;
              assert(r.arrived <= r.length);
              observe(sink);
            }
            deliver(e.peer, cores.get(e.peer).chunk(from, e.frame));
          });
          break;
        }
        case "write": {
          assert(state, "relay attempted to write");
          const delay = Math.ceil(e.bytes.length * 1e6 / ((slowWrites ? 2 : 200) * 1024 * 1024));
          schedule(now + delay, () => {
            assert.equal(e.offset, state.committed, "sequential write completion");
            state.sink.set(e.bytes, e.offset);
            state.committed += e.bytes.length;
            state.first ??= now;
            assert(state.ranges.delete(e.offset), "write did not match a reserved range");
            observe(state);
            deliver(from, cores.get(from).written(key, BigInt(e.offset), e.bytes.length));
          });
          break;
        }
        case "complete":
          assert.equal(state.finish, null);
          assert.equal(state.committed, bytes.length);
          assert.equal(state.ranges.size, 0);
          assert.equal(hash(state.sink), attachment.sha256);
          state.finish = now;
          break;
        default: throw Error("unexpected " + e.type + " " + (e.code ?? ""));
      }
    }
  }
  try {
    for (const n of ids) {
      const plan = { authorId: source, roomId: room, messageSeq: 1, attachment, sourceId: source,
        receiving: stats.has(n), upstream: n === source ? null : (n === relay || !relayed ? source : relay),
        downstream: n === source && relayed ? [relay] : (n === source || n === relay ? leaves : []) };
      deliver(n, cores.get(n).update(JSON.stringify([plan]), grants, 0n));
    }
    leaves.forEach((n, i) => schedule(i * 70_000, () => {
      stats.get(n).start = now; deliver(n, cores.get(n).start(key));
    }));
    while (queue.length) {
      queue.sort((a,b) => b.at - a.at || b.serial - a.serial);
      const event = queue.pop();
      now = event.at;
      await event.run();
    }
    const results = [...stats.values()].map(s => {
      assert(s.finish !== null, "quiesced before complete");
      if (receivers === 1 && !relayed && rttMs === 50 && !slowWrites) {
        assert.equal(s.reservedPeak, budget, "build did not exercise the advertised candidate");
        if (range < budget) assert(s.aheadOfCursorPeak > 0, "delayed first read did not exercise reordering");
      }
      return {firstWriteMs: (s.first-s.start)/1000, controlledMs: (s.finish-s.start)/1000,
        reservedPeak: s.reservedPeak, arrivedUnwrittenPeak: s.arrivedUnwrittenPeak,
        completeUnwrittenPeak: s.completeUnwrittenPeak, aheadOfCursorPeak: s.aheadOfCursorPeak, sha256: hash(s.sink)};
    });
    console.log(JSON.stringify({backend:"WASM FileDelivery + controlled hop and write clock", wasm:hash(wasm),
      range, budget, hops: relayed ? 2 : 1, receivers, rttMs, slowWrites, reads, chunks, busy, peakFrames, results}));
  } finally {
    for (const core of cores.values()) core.free();
  }
}

for (const relayed of [false, true]) {
  await compare(relayed, 1, 0, false);
  await compare(relayed, 1, 50, false);
  await compare(relayed, 1, 50, true);
}
await compare(true, 4, 50, false);
