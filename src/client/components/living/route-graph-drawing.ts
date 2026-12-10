import {
  CARD_WIDTH,
  HEADER_HEIGHT,
  routeGraphLayout,
  type RouteGraphEdge,
  type RouteGraphNode,
  type RouteLayoutResult,
} from "./route-tree-layout";

export { CARD_WIDTH, HEADER_HEIGHT };

const CORNER_RADIUS = 8;
/** Minimum clearance between an orthogonal wire and any unrelated card. */
const CARD_PAD = 1.5;
const EDGE_EPS = 0.01;
const PAIR_OFFSET_Y = 7;
const PAIR_OFFSET_X = 16;
const BEND_PENALTY = 48;
const OVERLAP_PENALTY = 96;

export interface Point { x: number; y: number }
export interface Box { left: number; top: number; right: number; bottom: number }
export interface RouteCard {
  person: RouteGraphNode;
  x: number;
  box: Box;
}

export interface CrossingBridge {
  edgeIndex: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface Track { pos: number; secondary: boolean }
interface UsedSeg { horiz: boolean; fixed: number; min: number; max: number; owner: string }

const round1 = (value: number) => Math.round(value * 10) / 10;
const centerY = (box: Box) => (box.top + box.bottom) / 2;

function orthoSegmentClearsBox(a: Point, b: Point, box: Box, pad: number): boolean {
  const l = box.left - pad, r = box.right + pad, t = box.top - pad, bo = box.bottom + pad;
  if (Math.abs(a.y - b.y) < EDGE_EPS) {
    return a.y <= t || a.y >= bo || Math.max(a.x, b.x) <= l || Math.min(a.x, b.x) >= r;
  }
  if (Math.abs(a.x - b.x) < EDGE_EPS) {
    return a.x <= l || a.x >= r || Math.max(a.y, b.y) <= t || Math.min(a.y, b.y) >= bo;
  }
  return false;
}

function polylineClearsCards(points: readonly Point[], cards: readonly RouteCard[], from: RouteCard, to: RouteCard): boolean {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    for (const card of cards) {
      const endpoint = card === from || card === to;
      if (!orthoSegmentClearsBox(a, b, card.box, endpoint ? -EDGE_EPS : CARD_PAD)) return false;
    }
  }
  return true;
}

function simplifyOrthogonal(raw: readonly Point[]): Point[] {
  const compact: Point[] = [];
  for (const pt of raw) {
    const prev = compact[compact.length - 1];
    if (!prev || Math.abs(prev.x - pt.x) >= EDGE_EPS || Math.abs(prev.y - pt.y) >= EDGE_EPS) compact.push(pt);
  }
  if (compact.length <= 2) return compact;
  const out: Point[] = [compact[0]];
  for (let i = 1; i < compact.length - 1; i++) {
    const a = out[out.length - 1], b = compact[i], c = compact[i + 1];
    const sameX = Math.abs(a.x - b.x) < EDGE_EPS && Math.abs(b.x - c.x) < EDGE_EPS;
    const sameY = Math.abs(a.y - b.y) < EDGE_EPS && Math.abs(b.y - c.y) < EDGE_EPS;
    if (!sameX && !sameY) out.push(b);
  }
  out.push(compact[compact.length - 1]);
  return out;
}

function mergeIntervals(intervals: readonly [number, number][]): [number, number][] {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1];
    if (sorted[i][0] <= last[1] + 2) last[1] = Math.max(last[1], sorted[i][1]);
    else merged.push([sorted[i][0], sorted[i][1]]);
  }
  return merged;
}

/** Open corridor rails between merged card spans and along the canvas perimeter. */
function buildCorridorTracks(intervals: readonly [number, number][], limit: number): Track[] {
  const tracks: Track[] = [];
  const add = (pos: number, secondary: boolean) => {
    const p = round1(pos);
    if (p < 2 || p > limit - 2) return;
    const existing = tracks.find(track => Math.abs(track.pos - p) < 1);
    if (existing) { if (!secondary) existing.secondary = false; }
    else tracks.push({ pos: p, secondary });
  };
  const addGap = (start: number, end: number, outer: "start" | "end" | null) => {
    const span = end - start;
    if (span < 4) return;
    const mid = (start + end) / 2;
    add(mid, false);
    if (outer === "start" && span >= 14) { add(Math.max(4, start + 6), true); add(end - 6, true); }
    else if (outer === "end" && span >= 14) { add(start + 6, true); add(Math.min(end - 4, end - 6), true); }
    else if (span >= 24) { add(mid - 7, true); add(mid + 7, true); }
  };
  if (!intervals.length) return tracks;
  addGap(0, intervals[0][0], "start");
  for (let i = 1; i < intervals.length; i++) addGap(intervals[i - 1][1], intervals[i][0], null);
  addGap(intervals[intervals.length - 1][1], limit, "end");
  return tracks.sort((a, b) => a.pos - b.pos);
}

/** Deterministic orthogonal corridor router: direct pipes, bus combs, outline elbows, and minimal-bend channel routes. */
function routeOrthogonalEdges(
  cards: readonly RouteCard[],
  layout: RouteLayoutResult,
  rootId: string | null,
  edges: readonly RouteGraphEdge[],
): Point[][] {
  if (!edges.length) return [];
  const { width, height, outline, depths, parents } = layout;
  const byId = new Map(cards.map(card => [card.person.id, card]));
  const directed = rootId !== null;
  const directions = new Set(edges.map(edge => JSON.stringify([edge.from, edge.to])));
  const hasPaired = edges.some(edge => directions.has(JSON.stringify([edge.to, edge.from])));
  const spreadPorts = hasPaired || cards.length <= 16;

  const xTracks = buildCorridorTracks(mergeIntervals(cards.map(card => [card.box.left, card.box.right])), width);
  const yTracks = buildCorridorTracks(mergeIntervals(cards.map(card => [card.box.top, card.box.bottom])), height);
  const xSecondary = new Set(xTracks.filter(track => track.secondary).map(track => track.pos));
  const ySecondary = new Set(yTracks.filter(track => track.secondary).map(track => track.pos));

  const usedSegs: UsedSeg[] = [];
  const usedPorts = new Map<string, string>();
  const portKey = (pt: Point) => `${round1(pt.x)},${round1(pt.y)}`;

  const recordPath = (path: readonly Point[], owner: string) => {
    usedPorts.set(portKey(path[0]), owner);
    usedPorts.set(portKey(path[path.length - 1]), owner);
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      if (Math.abs(a.y - b.y) < EDGE_EPS) {
        usedSegs.push({ horiz: true, fixed: round1(a.y), min: Math.min(a.x, b.x), max: Math.max(a.x, b.x), owner });
      } else {
        usedSegs.push({ horiz: false, fixed: round1(a.x), min: Math.min(a.y, b.y), max: Math.max(a.y, b.y), owner });
      }
    }
  };

  const scorePath = (path: readonly Point[], owner: string, baseBias: number): number => {
    let cost = baseBias + (path.length - 2) * BEND_PENALTY;
    const startOwner = usedPorts.get(portKey(path[0]));
    if (startOwner && startOwner !== owner) cost += OVERLAP_PENALTY;
    const endOwner = usedPorts.get(portKey(path[path.length - 1]));
    if (endOwner && endOwner !== owner) cost += OVERLAP_PENALTY;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const horiz = Math.abs(a.y - b.y) < EDGE_EPS;
      const fixed = round1(horiz ? a.y : a.x);
      const min = horiz ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
      const max = horiz ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
      cost += max - min;
      if (i > 1 && i < path.length - 1) {
        if (horiz ? ySecondary.has(fixed) : xSecondary.has(fixed)) cost += 3;
      }
      for (const seg of usedSegs) {
        if (seg.owner === owner || seg.horiz !== horiz || Math.abs(seg.fixed - fixed) > 0.6) continue;
        const overlap = Math.min(max, seg.max) - Math.max(min, seg.min);
        if (overlap > 1) cost += OVERLAP_PENALTY + overlap;
      }
    }
    return cost;
  };

  const tryFastPath = (from: RouteCard, to: RouteCard, pairedShift: number): Point[] | null => {
    const fy = round1(centerY(from.box) + pairedShift * PAIR_OFFSET_Y);
    const ty = round1(centerY(to.box) + pairedShift * PAIR_OFFSET_Y);
    const fx = round1(from.x + pairedShift * PAIR_OFFSET_X);
    const tx = round1(to.x + pairedShift * PAIR_OFFSET_X);

    if (Math.abs(fy - ty) < 1) {
      const straight = [
        { x: to.x > from.x ? from.box.right : from.box.left, y: fy },
        { x: to.x > from.x ? to.box.left : to.box.right, y: fy },
      ];
      if (polylineClearsCards(straight, cards, from, to)) return straight;
    }
    if (Math.abs(fx - tx) < 1) {
      const straight = [
        { x: fx, y: to.box.top > from.box.top ? from.box.bottom : from.box.top },
        { x: fx, y: to.box.top > from.box.top ? to.box.top : to.box.bottom },
      ];
      if (polylineClearsCards(straight, cards, from, to)) return straight;
    }
    // Directed adjacent-column shared bus comb (e.g. SFU -> A, B, C).
    if (directed && !outline && pairedShift === 0) {
      const fromDepth = depths.get(from.person.id), toDepth = depths.get(to.person.id);
      if (fromDepth !== undefined && toDepth === fromDepth + 1 && to.box.left > from.box.right + 8) {
        const midX = round1((from.box.right + to.box.left) / 2);
        const bus = simplifyOrthogonal([{ x: from.box.right, y: fy }, { x: midX, y: fy }, { x: midX, y: ty }, { x: to.box.left, y: ty }]);
        if (polylineClearsCards(bus, cards, from, to)) return bus;
      }
    }
    // Directed narrow outline L-elbow (parent South-left trunk -> child West).
    if (directed && outline && pairedShift === 0 && parents.get(to.person.id) === from.person.id) {
      if (to.box.top > from.box.bottom && to.box.left >= from.box.left + 20) {
        const trunkX = round1(from.box.left + 12);
        const elbow = simplifyOrthogonal([{ x: trunkX, y: from.box.bottom }, { x: trunkX, y: ty }, { x: to.box.left, y: ty }]);
        if (polylineClearsCards(elbow, cards, from, to)) return elbow;
      }
    }
    return null;
  };

  /** Nearest clear corridor tracks immediately outside a card's left/right or top/bottom faces. */
  const adjacentTracks = (tracks: readonly Track[], min: number, max: number): number[] => {
    const out: number[] = [];
    for (let i = tracks.length - 1; i >= 0; i--) if (tracks[i].pos < min - 1) { out.push(tracks[i].pos); break; }
    for (let i = 0; i < tracks.length; i++) if (tracks[i].pos > max + 1) { out.push(tracks[i].pos); break; }
    return out;
  };

  const routeMultiBend = (from: RouteCard, to: RouteCard, pairedShift: number, owner: string): Point[] => {
    let best: Point[] | null = null;
    let bestScore = Infinity;
    const consider = (raw: readonly Point[], bias: number) => {
      const path = simplifyOrthogonal(raw);
      if (path.length < 2 || !polylineClearsCards(path, cards, from, to)) return;
      const score = scorePath(path, owner, bias);
      if (score < bestScore) { bestScore = score; best = path; }
    };

    const yShifts = pairedShift !== 0 ? [pairedShift] : spreadPorts ? [0, -1, 1] : [0];
    const xShifts = pairedShift !== 0 ? [pairedShift] : spreadPorts ? [0, -1, 1] : [0];
    const fromCy = centerY(from.box), toCy = centerY(to.box);
    const dy = toCy - fromCy, dx = to.x - from.x;

    // 1-bend L and 2-bend H-V-H / V-H-V corridor routes.
    for (const sy of yShifts) {
      const fy = round1(fromCy + sy * PAIR_OFFSET_Y);
      const fromBias = sy === 0 ? 0 : 8 + (dy * sy > 0 ? 0 : 4);
      for (const tyShift of yShifts) {
        const ty = round1(toCy + tyShift * PAIR_OFFSET_Y);
        const portBias = fromBias + (tyShift === 0 ? 0 : 8 + (-dy * tyShift > 0 ? 0 : 4));
        for (const { pos: x } of xTracks) {
          const sx = x > from.box.right ? from.box.right : x < from.box.left ? from.box.left : null;
          const ex = x > to.box.right ? to.box.right : x < to.box.left ? to.box.left : null;
          if (sx === null || ex === null) continue;
          const dirBias = directed ? (sx === from.box.left ? 20 : 0) + (ex === to.box.right ? 14 : 0) : 0;
          consider([{ x: sx, y: fy }, { x, y: fy }, { x, y: ty }, { x: ex, y: ty }], portBias + dirBias);
        }
      }
      for (const txShift of xShifts) {
        const tx = round1(to.x + txShift * PAIR_OFFSET_X);
        const sx = tx > from.box.right ? from.box.right : tx < from.box.left ? from.box.left : null;
        const ey = fy < to.box.top ? to.box.top : fy > to.box.bottom ? to.box.bottom : null;
        if (sx !== null && ey !== null) consider([{ x: sx, y: fy }, { x: tx, y: fy }, { x: tx, y: ey }], fromBias + 4);
      }
    }
    for (const sxShift of xShifts) {
      const fx = round1(from.x + sxShift * PAIR_OFFSET_X);
      const fromBias = sxShift === 0 ? 0 : 8 + (dx * sxShift > 0 ? 0 : 4);
      for (const txShift of xShifts) {
        const tx = round1(to.x + txShift * PAIR_OFFSET_X);
        const portBias = fromBias + (txShift === 0 ? 0 : 8 + (-dx * txShift > 0 ? 0 : 4));
        for (const { pos: y } of yTracks) {
          const sy = y > from.box.bottom ? from.box.bottom : y < from.box.top ? from.box.top : null;
          const ey = y > to.box.bottom ? to.box.bottom : y < to.box.top ? to.box.top : null;
          if (sy === null || ey === null) continue;
          consider([{ x: fx, y: sy }, { x: fx, y }, { x: tx, y }, { x: tx, y: ey }], portBias + (directed ? 6 : 0));
        }
      }
      for (const tyShift of yShifts) {
        const ty = round1(toCy + tyShift * PAIR_OFFSET_Y);
        const sy = ty > from.box.bottom ? from.box.bottom : ty < from.box.top ? from.box.top : null;
        const ex = fx < to.box.left ? to.box.left : fx > to.box.right ? to.box.right : null;
        if (sy !== null && ex !== null) consider([{ x: fx, y: sy }, { x: fx, y: ty }, { x: ex, y: ty }], fromBias + 4);
      }
    }
    if (best) return best;

    // 3-bend and 4-bend guaranteed corridor highways (rim-to-side or interior-to-interior).
    const fy = round1(fromCy + pairedShift * PAIR_OFFSET_Y);
    const ty = round1(toCy + pairedShift * PAIR_OFFSET_Y);
    const fx = round1(from.x + pairedShift * PAIR_OFFSET_X);
    const tx = round1(to.x + pairedShift * PAIR_OFFSET_X);
    const fromXs = adjacentTracks(xTracks, from.box.left, from.box.right);
    const toXs = adjacentTracks(xTracks, to.box.left, to.box.right);
    const fromYs = adjacentTracks(yTracks, from.box.top, from.box.bottom);
    const toYs = adjacentTracks(yTracks, to.box.top, to.box.bottom);

    for (const x1 of fromXs) {
      const sx = x1 > from.box.right ? from.box.right : from.box.left;
      for (const y1 of toYs) {
        const ey = y1 > to.box.bottom ? to.box.bottom : to.box.top;
        consider([{ x: sx, y: fy }, { x: x1, y: fy }, { x: x1, y: y1 }, { x: tx, y: y1 }, { x: tx, y: ey }], 0);
      }
    }
    for (const y1 of fromYs) {
      const sy = y1 > from.box.bottom ? from.box.bottom : from.box.top;
      for (const x1 of toXs) {
        const ex = x1 > to.box.right ? to.box.right : to.box.left;
        consider([{ x: fx, y: sy }, { x: fx, y: y1 }, { x: x1, y: y1 }, { x: x1, y: ty }, { x: ex, y: ty }], 0);
      }
    }
    if (best) return best;

    for (const y1 of fromYs) {
      const sy = y1 > from.box.bottom ? from.box.bottom : from.box.top;
      for (const y2 of toYs) {
        const ey = y2 > to.box.bottom ? to.box.bottom : to.box.top;
        for (const { pos: xm } of xTracks) {
          consider([{ x: fx, y: sy }, { x: fx, y: y1 }, { x: xm, y: y1 }, { x: xm, y: y2 }, { x: tx, y: y2 }, { x: tx, y: ey }], 0);
        }
      }
    }
    for (const x1 of fromXs) {
      const sx = x1 > from.box.right ? from.box.right : from.box.left;
      for (const x2 of toXs) {
        const ex = x2 > to.box.right ? to.box.right : to.box.left;
        for (const { pos: ym } of yTracks) {
          consider([{ x: sx, y: fy }, { x: x1, y: fy }, { x: x1, y: ym }, { x: x2, y: ym }, { x: x2, y: ty }, { x: ex, y: ty }], 0);
        }
      }
    }
    if (best) return best;

    // Unreachable fallback on corridor-spaced layouts.
    const midX = round1((from.box.right + to.box.left) / 2);
    return simplifyOrthogonal([{ x: from.box.right, y: fy }, { x: midX, y: fy }, { x: midX, y: ty }, { x: to.box.left, y: ty }]);
  };

  const results: Point[][] = new Array(edges.length);
  const deferred: number[] = [];
  // Pass 1: route direct aligned pipes, bus combs, and outline elbows first.
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i], from = byId.get(edge.from)!, to = byId.get(edge.to)!;
    const pairedShift = directions.has(JSON.stringify([edge.to, edge.from])) ? (edge.from < edge.to ? -1 : 1) : 0;
    const owner = directed ? edge.from : `e:${i}`;
    const fast = tryFastPath(from, to, pairedShift);
    if (fast) { recordPath(fast, owner); results[i] = fast; }
    else deferred.push(i);
  }
  // Pass 2: route remaining multi-bend edges cleanly around Pass 1 paths.
  for (const i of deferred) {
    const edge = edges[i], from = byId.get(edge.from)!, to = byId.get(edge.to)!;
    const pairedShift = directions.has(JSON.stringify([edge.to, edge.from])) ? (edge.from < edge.to ? -1 : 1) : 0;
    const owner = directed ? edge.from : `e:${i}`;
    const path = routeMultiBend(from, to, pairedShift, owner);
    recordPath(path, owner);
    results[i] = path;
  }
  return results;
}

/** Locate true perpendicular wire intersections so crossing halos break only at real crossings, never at shared bus forks. */
export function crossingBridges(lines: readonly (readonly Point[])[], halfSpan = 6): CrossingBridge[] {
  const bridges: CrossingBridge[] = [];
  for (let i = 1; i < lines.length; i++) {
    const upper = lines[i];
    for (let u = 1; u < upper.length; u++) {
      const a = upper[u - 1], b = upper[u];
      const upperHoriz = Math.abs(a.y - b.y) < EDGE_EPS;
      const uMinX = Math.min(a.x, b.x), uMaxX = Math.max(a.x, b.x);
      const uMinY = Math.min(a.y, b.y), uMaxY = Math.max(a.y, b.y);
      for (let j = 0; j < i; j++) {
        const lower = lines[j];
        for (let l = 1; l < lower.length; l++) {
          const c = lower[l - 1], d = lower[l];
          const lowerHoriz = Math.abs(c.y - d.y) < EDGE_EPS;
          if (upperHoriz === lowerHoriz) continue;
          if (upperHoriz) {
            const x = c.x, y = a.y;
            const lMinY = Math.min(c.y, d.y), lMaxY = Math.max(c.y, d.y);
            if (x > uMinX + 2 && x < uMaxX - 2 && y > lMinY + 2 && y < lMaxY - 2) {
              bridges.push({ edgeIndex: i, x1: round1(Math.max(uMinX, x - halfSpan)), y1: round1(y), x2: round1(Math.min(uMaxX, x + halfSpan)), y2: round1(y) });
            }
          } else {
            const x = a.x, y = c.y;
            const lMinX = Math.min(c.x, d.x), lMaxX = Math.max(c.x, d.x);
            if (y > uMinY + 2 && y < uMaxY - 2 && x > lMinX + 2 && x < lMaxX - 2) {
              bridges.push({ edgeIndex: i, x1: round1(x), y1: round1(Math.max(uMinY, y - halfSpan)), x2: round1(x), y2: round1(Math.min(uMaxY, y + halfSpan)) });
            }
          }
        }
      }
    }
  }
  return bridges;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Trace an orthogonal polyline with smooth rounded 90-degree elbows. */
export function tracePath(points: readonly Point[]): string {
  if (!points.length) return "";
  let path = `M ${round1(points[0].x)} ${round1(points[0].y)}`;
  for (let index = 1; index < points.length - 1; index++) {
    const [before, turn, after] = [points[index - 1], points[index], points[index + 1]];
    const arriving = distance(before, turn), departing = distance(turn, after);
    const radius = Math.min(CORNER_RADIUS, arriving / 2, departing / 2);
    if (radius < 0.5) continue;
    const start = { x: turn.x + (before.x - turn.x) * radius / arriving, y: turn.y + (before.y - turn.y) * radius / arriving };
    const end = { x: turn.x + (after.x - turn.x) * radius / departing, y: turn.y + (after.y - turn.y) * radius / departing };
    path += ` L ${round1(start.x)} ${round1(start.y)} Q ${round1(turn.x)} ${round1(turn.y)} ${round1(end.x)} ${round1(end.y)}`;
  }
  const end = points[points.length - 1];
  return `${path} L ${round1(end.x)} ${round1(end.y)}`;
}

/** Draw the projected people and service cards from the single `routeGraphLayout` owner. */
export function routeGraphDrawing(nodes: readonly RouteGraphNode[], rootId: string | null,
  edges: readonly RouteGraphEdge[], containerWidth: number) {
  const layout = routeGraphLayout(nodes, rootId, edges, containerWidth);
  const cards: RouteCard[] = nodes.map(person => {
    const point = layout.points.get(person.id)!;
    const top = round1(point.y - HEADER_HEIGHT / 2);
    return {
      person,
      x: point.x,
      box: {
        left: round1(point.x - CARD_WIDTH / 2 + 1),
        top,
        right: round1(point.x + CARD_WIDTH / 2 - 1),
        bottom: round1(top + HEADER_HEIGHT),
      },
    };
  });
  const lines = routeOrthogonalEdges(cards, layout, rootId, edges);
  return { width: layout.width, height: layout.height, cards, lines };
}
