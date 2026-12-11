const DEFAULT_DEBOUNCE_MS = 250;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_LINEAR_DELTA = 16;
const MAX_LINEAR_SPAN = 48;
const MAX_PBA_SPAN = 256;
const PBA_MARGIN = 16;
const MAX_PREDICTED_THREE_PORTS = 16;
const MAX_PREDICTED_TWO_PORTS = 12;

const IPV4_PATTERN = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

export type ObservedIceCandidate = RTCIceCandidateInit & { origin?: string | null };

export interface SymmetricSrflxPredictorOptions {
  debounceMs?: number;
  onPredict: (candidates: RTCIceCandidateInit[]) => void;
}

interface ParsedSrflx {
  ip: string;
  raddr: string;
  port: number;
  ufrag: string;
}

interface SourceObservation {
  ports: number[];
  portSet: Set<number>;
  template: RTCIceCandidateInit;
}

/** Public IPv4 check mirroring `UdpObservation::valid_address` plus RFC 6598 CGNAT private space. */
export function isValidPublicIpv4(ip: string): boolean {
  const match = IPV4_PATTERN.exec(ip);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const rem = x % y;
    x = y;
    y = rem;
  }
  return x;
}

function vanDerCorput(n: number): number {
  let result = 0;
  let denom = 1;
  let value = n;
  while (value > 0) {
    denom *= 2;
    result += (value & 1) / denom;
    value >>>= 1;
  }
  return result;
}

function parseObservedSrflx(candidate: RTCIceCandidateInit, expectedUfrag?: string): ParsedSrflx | null {
  const line = candidate.candidate?.trim();
  if (!line) return null;
  const fields = line.split(/\s+/);
  if (fields.length < 8 || (fields.length - 8) % 2 !== 0) return null;
  if (!fields[0].startsWith("candidate:") || fields[0].length <= "candidate:".length) return null;
  if (fields[1] !== "1" || fields[2].toLowerCase() !== "udp") return null;
  if (!/^\d+$/.test(fields[3]) || !/^\d+$/.test(fields[5])) return null;
  if (fields[6].toLowerCase() !== "typ" || fields[7].toLowerCase() !== "srflx") return null;
  const ip = fields[4];
  if (!isValidPublicIpv4(ip)) return null;
  const port = Number(fields[5]);
  if (port < MIN_PORT || port > MAX_PORT) return null;

  let extUfrag: string | undefined;
  let raddr = "";
  for (let i = 8; i + 1 < fields.length; i += 2) {
    const key = fields[i]!.toLowerCase();
    const value = fields[i + 1]!;
    if (key === "ufrag" && value) {
      extUfrag = value;
    } else if (key === "raddr" && value) {
      raddr = value.toLowerCase();
    }
  }
  const candidateUfrag = candidate.usernameFragment?.trim() || extUfrag;
  const normalizedExpected = expectedUfrag?.trim() || undefined;
  if (candidateUfrag && normalizedExpected && candidateUfrag !== normalizedExpected) return null;
  const ufrag = candidateUfrag || normalizedExpected;
  if (!ufrag) return null;

  return { ip, raddr, port, ufrag };
}

function rewriteSrflxCandidate(template: RTCIceCandidateInit, ufrag: string, port: number): RTCIceCandidateInit {
  const fields = template.candidate!.trim().split(/\s+/);
  fields[5] = String(port);
  let raddrIndex = -1;
  let rportIndex = -1;
  for (let i = 8; i + 1 < fields.length; i += 2) {
    const key = fields[i].toLowerCase();
    if (key === "raddr") {
      fields[i + 1] = "0.0.0.0";
      raddrIndex = i;
    } else if (key === "rport") {
      fields[i + 1] = "0";
      rportIndex = i;
    }
  }
  if (raddrIndex === -1 && rportIndex === -1) {
    fields.splice(8, 0, "raddr", "0.0.0.0", "rport", "0");
  } else if (raddrIndex === -1) {
    fields.splice(rportIndex, 0, "raddr", "0.0.0.0");
  } else if (rportIndex === -1) {
    fields.splice(raddrIndex + 2, 0, "rport", "0");
  }
  const rewritten: RTCIceCandidateInit = {
    candidate: fields.join(" "),
    usernameFragment: ufrag,
  };
  if (template.sdpMid != null) rewritten.sdpMid = template.sdpMid;
  if (template.sdpMLineIndex != null) rewritten.sdpMLineIndex = template.sdpMLineIndex;
  return rewritten;
}

/** Predict bounded symmetric-NAT probe ports from sorted distinct srflx observations. */
export function predictSymmetricPorts(observedPorts: readonly number[]): number[] {
  const sorted = [...new Set(observedPorts)].sort((a, b) => a - b);
  if (sorted.length < 2) return [];
  const seen = new Set(sorted);
  const result: number[] = [];
  const push = (port: number, limit: number): void => {
    if (result.length >= limit || port < MIN_PORT || port > MAX_PORT || seen.has(port)) return;
    seen.add(port);
    result.push(port);
  };

  if (sorted.length >= 3) {
    const [p0, p1, p2] = sorted;
    const d1 = p1 - p0;
    const d2 = p2 - p1;
    const span = p2 - p0;
    if (d1 >= 1 && d1 <= MAX_LINEAR_DELTA && d2 >= 1 && d2 <= MAX_LINEAR_DELTA && span <= MAX_LINEAR_SPAN) {
      const common = gcd(d1, d2);
      const step = common <= MAX_LINEAR_DELTA ? common : Math.min(d1, d2);
      for (let port = p0 + step; port < p2 && result.length < MAX_PREDICTED_THREE_PORTS; port += step) {
        push(port, MAX_PREDICTED_THREE_PORTS);
      }
      for (let k = 1; result.length < MAX_PREDICTED_THREE_PORTS; k++) {
        const up = p2 + k * step;
        const down = p0 - k * step;
        if (up > MAX_PORT && down < MIN_PORT) break;
        push(up, MAX_PREDICTED_THREE_PORTS);
        push(down, MAX_PREDICTED_THREE_PORTS);
      }
      return result;
    }
    if (span <= MAX_PBA_SPAN) {
      const lo = Math.max(MIN_PORT, p0 - PBA_MARGIN);
      const hi = Math.min(MAX_PORT, p2 + PBA_MARGIN);
      const width = hi - lo + 1;
      const maxIterations = Math.max(1024, width * 4);
      for (let n = 1; result.length < MAX_PREDICTED_THREE_PORTS && n <= maxIterations; n++) {
        push(lo + Math.floor(vanDerCorput(n) * width), MAX_PREDICTED_THREE_PORTS);
      }
      return result;
    }
    return [];
  }

  const [p0, p1] = sorted;
  const delta = p1 - p0;
  if (delta < 1 || delta > MAX_LINEAR_DELTA) return [];
  const step = delta <= 4 ? delta : 1;
  const interior: number[] = [];
  for (let port = p0 + step; port < p1; port += step) interior.push(port);
  let interiorIndex = 0;
  for (let k = 1; result.length < MAX_PREDICTED_TWO_PORTS; k++) {
    const up = p1 + k * step;
    const down = p0 - k * step;
    const hasInterior = interiorIndex < interior.length;
    if (up > MAX_PORT && down < MIN_PORT && !hasInterior) break;
    push(up, MAX_PREDICTED_TWO_PORTS);
    push(down, MAX_PREDICTED_TWO_PORTS);
    if (hasInterior) push(interior[interiorIndex++]!, MAX_PREDICTED_TWO_PORTS);
  }
  return result;
}

/**
 * Predicts bounded symmetric-NAT remote srflx ports for Web-to-Web ICE pairs
 * from ordinary remote srflx candidates, emitting at most one batch per ICE generation.
 */
export class SymmetricSrflxPredictor {
  private readonly debounceMs: number;
  private readonly onPredict: (candidates: RTCIceCandidateInit[]) => void;
  private retired = false;
  private generation: string | null = null;
  private generationFired = false;
  private readonly closedGenerations = new Set<string>();
  private readonly suppressedGenerations = new Set<string>();
  private readonly bySource = new Map<string, SourceObservation>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingKey: string | null = null;

  constructor(options: SymmetricSrflxPredictorOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.onPredict = options.onPredict;
  }

  /** Cancels pending state from an older ICE generation when remote SDP changes ufrag. */
  syncGeneration(ufrag?: string | null): void {
    if (this.retired) return;
    const target = ufrag?.trim();
    if (!target || this.generation === target) return;
    if (this.generation !== null) this.closedGenerations.add(this.generation);
    this.clearTimer();
    this.generation = target;
    this.generationFired = this.closedGenerations.has(target) || this.suppressedGenerations.has(target);
    this.bySource.clear();
  }

  observe(candidate: ObservedIceCandidate, expectedUfrag?: string): void {
    if (this.retired) return;
    if (candidate.origin === "linear") {
      this.retireGeneration(candidate.usernameFragment ?? expectedUfrag);
      return;
    }
    if (candidate.origin != null) return;

    const parsed = parseObservedSrflx(candidate, expectedUfrag);
    if (!parsed) return;
    const { ip, raddr, port, ufrag } = parsed;
    if (this.closedGenerations.has(ufrag)) return;

    if (this.generation !== ufrag) {
      if (this.generation !== null) this.closedGenerations.add(this.generation);
      this.clearTimer();
      this.generation = ufrag;
      this.generationFired = false;
      this.bySource.clear();
    }
    if (this.generationFired) return;

    const key = `${ip}\0${raddr}`;
    const entry = this.bySource.get(key);
    if (!entry) {
      this.bySource.set(key, { ports: [port], portSet: new Set([port]), template: candidate });
      return;
    }
    if (entry.portSet.has(port)) return;
    if (entry.template.sdpMid == null && entry.template.sdpMLineIndex == null
      && (candidate.sdpMid != null || candidate.sdpMLineIndex != null)) {
      entry.template = candidate;
    }
    entry.portSet.add(port);
    entry.ports.push(port);

    if (entry.ports.length >= 3) {
      this.fire(entry);
    } else if (entry.ports.length === 2 && this.timer === undefined) {
      const [p0, p1] = [...entry.ports].sort((a, b) => a - b);
      if (p1 - p0 <= MAX_LINEAR_DELTA) {
        this.pendingKey = key;
        const generation = ufrag;
        this.timer = setTimeout(() => {
          this.timer = undefined;
          const targetKey = this.pendingKey;
          this.pendingKey = null;
          if (this.retired || this.generationFired || this.generation !== generation || !targetKey) return;
          const target = this.bySource.get(targetKey);
          if (target) this.fire(target);
        }, this.debounceMs);
      }
    }
  }

  /** Suppresses local prediction for a generation where the peer already sends linear hypotheses. */
  retireGeneration(ufrag?: string | null): void {
    const target = ufrag?.trim() || this.generation;
    if (!target) return;
    this.suppressedGenerations.add(target);
    this.closedGenerations.add(target);
    if (this.generation === target) {
      this.clearTimer();
      this.generationFired = true;
      this.bySource.clear();
    }
  }

  isGenerationActive(ufrag: string): boolean {
    return !this.retired && !this.suppressedGenerations.has(ufrag);
  }

  retire(): void {
    this.retired = true;
    this.clearTimer();
    this.bySource.clear();
  }

  private fire(entry: SourceObservation): void {
    this.clearTimer();
    this.generationFired = true;
    const ufrag = this.generation;
    if (!ufrag || this.retired || this.suppressedGenerations.has(ufrag)) return;
    const ports = predictSymmetricPorts(entry.ports);
    if (!ports.length) return;
    this.onPredict(ports.map(port => rewriteSrflxCandidate(entry.template, ufrag, port)));
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingKey = null;
  }
}
