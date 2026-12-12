import type { NatMode } from "./network";
import type { ProbeResult } from "./udp";

interface NativePair {
  id: string;
  peerId: string;
  preparation: "available" | null;
}

type NativeRecord = {
  atMs: number;
  event:
    | { type: "plan"; roomHostSessionId: string | null; pairs: NativePair[] }
    | { type: "native-command"; command: { type: string; pairId?: string; state?: string } }
    | { type: "native-signal"; pairId: string; udp: string | null }
    | { type: "admitted" | "participant-closed" | "process-closed" };
};

export function connectedNativePair(records: readonly NativeRecord[], {
  prepared = false, since = 0, replaces,
}: { prepared?: boolean; since?: number; replaces?: NativePair } = {}) {
  const plan = records.findLast(row => row.event.type === "plan")?.event;
  if (plan?.type !== "plan" || !plan.roomHostSessionId) return;
  const pair = plan.pairs.find(pair => pair.peerId === plan.roomHostSessionId);
  if (!pair || (replaces && (pair.peerId !== replaces.peerId || pair.id === replaces.id))) return;
  const link = records.findLast(row => row.event.type === "native-command"
    && row.event.command.type === "link_state" && row.event.command.pairId === pair.id);
  if (link?.event.type !== "native-command" || link.event.command.state !== "connected" || link.atMs < since) return;
  if (prepared && (pair.preparation !== "available" || !records.some(row => row.event.type === "native-signal"
    && row.event.pairId === pair.id && row.event.udp === "complete" && row.atMs <= link.atMs))) return;
  return { ...pair, connectedAt: link.atMs };
}

export function checkCalibration(before: ProbeResult): void {
  if (before.received !== before.sent || before.mappings.length !== 3 ||
      before.mappings.some(mapping => !mapping.address.startsWith("198.51.100."))) {
    throw new Error("Baseline probe did not traverse the expected NAT and all three destinations");
  }
}

export function checkMapping(probe: ProbeResult, mode: NatMode): void {
  const ports = new Set(probe.mappings.map(value => value.port));
  if (probe.mappings.length !== 3 || (mode === "preserve" ? ports.size !== 1 : ports.size < 2)) {
    throw new Error(`Observed mappings do not match the configured ${mode} SNAT behavior`);
  }
  if (mode === "sequential" || mode === "descending") {
    const observed = probe.mappings.map(value => value.port);
    const step = mode === "descending" ? -1 : 1;
    if (observed[1]! - observed[0]! !== step || observed[2]! - observed[1]! !== step) {
      throw new Error("Sequential SNAT allocation direction did not match the requested mapping");
    }
    const ordered = [...ports].sort((a, b) => a - b);
    if (ordered.length !== 3 || ordered[0]! < 40000 || ordered[2]! >= 44096 ||
      ordered[1]! !== ordered[0]! + 1 || ordered[2]! !== ordered[1]! + 1) {
      throw new Error("Sequential SNAT did not allocate consecutive ports across three destinations");
    }
  }
}
