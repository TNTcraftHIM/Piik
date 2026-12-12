import { describe, expect, it } from "vitest";
import { checkCalibration, checkMapping, connectedNativePair } from "../scripts/network-lab/scenarios";
import { packetFlows } from "../scripts/network-lab/packets";
import type { ProbeResult } from "../scripts/network-lab/udp";

const baseline: ProbeResult = { sent: 12, received: 12, receivedBytes: 14400, durationMs: 850, sendDurationMs: 250,
  rttMs: [1, 2, 1], mappings: ["198.51.100.1:41001", "198.51.100.1:41002", "198.51.100.2:41001"].map(destination =>
    ({ destination, address: "198.51.100.11", port: 45678 })) };

describe("network laboratory evidence", () => {
  it("requires a connected incarnation of the current Native room-host pair", () => {
    type Record = Parameters<typeof connectedNativePair>[0][number];
    const original = { id: "original", peerId: "host", preparation: null };
    const lobby = { id: "lobby", peerId: "other", preparation: "available" } as const;
    const replacement = { ...original, id: "replacement" };
    const plan = (atMs: number, pairs: Extract<Record["event"], { type: "plan" }>["pairs"], roomHostSessionId = "host"): Record => ({
      atMs, event: { type: "plan", roomHostSessionId, pairs },
    });
    const link = (atMs: number, pairId: string, state = "connected"): Record => ({
      atMs, event: { type: "native-command", command: { type: "link_state", pairId, state } },
    });
    const records = [plan(0, [original, lobby]), link(1, "lobby")];
    expect(connectedNativePair(records)).toBeUndefined();
    records.push(link(2, "original"));
    expect(connectedNativePair(records)).toEqual({ ...original, connectedAt: 2 });
    const outage = { since: 10, replaces: original };
    expect(connectedNativePair([...records, link(11, "original")], outage)).toBeUndefined();
    records.push(plan(8, [replacement, lobby]), link(9, "replacement"));
    expect(connectedNativePair(records, outage)).toBeUndefined();
    records.push(link(11, "replacement"));
    expect(connectedNativePair(records, outage)).toEqual({ ...replacement, connectedAt: 11 });
    expect(connectedNativePair([...records, plan(12, [lobby], "other"), link(13, "lobby")], outage)).toBeUndefined();
    expect(connectedNativePair([...records, link(12, "replacement", "failed")], outage)).toBeUndefined();
    expect(connectedNativePair([...records, plan(12, [lobby])], outage)).toBeUndefined();
  });

  it("ties a NAT preparation grant and completion to the connected incarnation", () => {
    type Record = Parameters<typeof connectedNativePair>[0][number];
    const expected = { id: "prepared", peerId: "host", preparation: "available" } as const;
    const plan: Record = { atMs: 0, event: { type: "plan", roomHostSessionId: "host", pairs: [expected] } };
    const link: Record = { atMs: 2, event: { type: "native-command", command: { type: "link_state", pairId: "prepared", state: "connected" } } };
    const complete = (atMs: number, pairId: string): Record => ({ atMs, event: { type: "native-signal", pairId, udp: "complete" } });
    const options = { prepared: true };
    expect(connectedNativePair([plan, complete(1, "other"), link], options)).toBeUndefined();
    expect(connectedNativePair([plan, link, complete(3, "prepared")], options)).toBeUndefined();
    expect(connectedNativePair([plan, complete(1, "prepared"), link], options)).toEqual({ ...expected, connectedAt: 2 });
  });

  it("rejects a bypassed NAT or broken baseline", () => {
    expect(() => checkCalibration({ ...baseline, mappings: [] })).toThrow();
    expect(() => checkCalibration({ ...baseline, received: 11 })).toThrow();
    expect(() => checkCalibration({ ...baseline, mappings: baseline.mappings.map(value => ({ ...value, address: "10.71.1.2" })) })).toThrow();
  });

  it("checks mapping observations rather than trusting a NAT configuration name", () => {
    expect(() => checkMapping(baseline, "preserve")).not.toThrow();
    const random = { ...baseline, mappings: baseline.mappings.map((value, index) => ({ ...value, port: value.port + index })) };
    expect(() => checkMapping(random, "preserve")).toThrow();
    const sequential = { ...baseline, mappings: baseline.mappings.map((value, index) => ({ ...value, port: 40000 + index })) };
    expect(() => checkMapping(sequential, "sequential")).not.toThrow();
    const descending = { ...sequential, mappings: [...sequential.mappings].reverse() };
    expect(() => checkMapping(descending, "descending")).not.toThrow();
    expect(() => checkMapping(descending, "sequential")).toThrow();
    expect(() => checkMapping(sequential, "descending")).toThrow();
    expect(() => checkMapping(baseline, "sequential")).toThrow();
    expect(() => checkMapping({ ...sequential, mappings: sequential.mappings.map((value, index) => ({ ...value, port: value.port + index })) }, "sequential")).toThrow();
    expect(() => checkMapping({ ...random, mappings: random.mappings.map((value, index) => ({ ...value, port: 1024 + index })) }, "sequential")).toThrow();
  });

  it("reads clear RTP/RTCP headers from a bounded capture and rejects truncation", () => {
    const header = Buffer.alloc(24); header.writeUInt32LE(0xa1b2c3d4, 0); header.writeUInt16LE(2, 4);
    header.writeUInt16LE(4, 6); header.writeUInt32LE(96, 16); header.writeUInt32LE(1, 20);
    const frame = Buffer.from("00000000000000000000000008004500002c0000000040110000c633640bc633640c138817700018000080600001000000010000000100000000", "hex");
    const record = Buffer.alloc(16); record.writeUInt32LE(1, 0); record.writeUInt32LE(frame.length, 8); record.writeUInt32LE(frame.length, 12);
    const capture = Buffer.concat([header, record, frame]);
    expect(packetFlows(capture)[0]).toMatchObject({ source: "198.51.100.11", destination: "198.51.100.12", sourcePort: 5000, destinationPort: 6000, kind: "rtp" });
    capture[24 + 16 + 43] = 201;
    expect(packetFlows(capture)[0]?.kind).toBe("rtcp");
    expect(packetFlows(capture, { startMs: 2000, endMs: 5000 })).toEqual([]);
    expect(packetFlows(capture, { startMs: 500, endMs: 1500 })).toHaveLength(1);
    expect(() => packetFlows(capture.subarray(0, -1))).toThrow();
  });
});
