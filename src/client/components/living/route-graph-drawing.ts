import { routeGraphLayout, type RouteGraphEdge, type RouteGraphNode } from "./route-tree-layout";

export const CARD_WIDTH = 122;
export const HEADER_HEIGHT = 38;
const CLEARANCE = 6;
const CARD_GAP = 14;
/** Free space around the outermost cards, for a line that passes one of them. */
const MARGIN = CLEARANCE + 2;
const CORNER_RADIUS = 4;
/** A box's own edge is not its inside. */
const EDGE = .01;

export interface Point { x: number; y: number }
export interface Box { left: number; top: number; right: number; bottom: number }
export interface RouteCard {
  person: RouteGraphNode;
  x: number;
  box: Box;
}
/** Where a line may meet a card: a point on the card's edge, and the point a clearance out from it. */
interface Exit { at: Point; out: Point }

/** The space around a card that no line enters except to end at the card. */
const wall = ({ box }: RouteCard, clearance: number): Box => ({
  left: box.left - clearance, top: box.top - clearance, right: box.right + clearance, bottom: box.bottom + clearance,
});
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Where the stretch between two points is inside a box: the two fractions of the way, or null when it stays out. */
function inside(a: Point, b: Point, box: Box, edge = EDGE): [number, number] | null {
  // Disjoint coordinate ranges have no segment inside the box.
  if (Math.max(a.x, b.x) < box.left || Math.min(a.x, b.x) > box.right
    || Math.max(a.y, b.y) < box.top || Math.min(a.y, b.y) > box.bottom) return null;
  let enter = 0, leave = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const sides: [number, number][] = [[-dx, a.x - box.left - edge], [dx, box.right - edge - a.x],
    [-dy, a.y - box.top - edge], [dy, box.bottom - edge - a.y]];
  for (const [direction, room] of sides) {
    if (direction === 0) {
      if (room < 0) return null;
    } else if (direction < 0) enter = Math.max(enter, room / direction);
    else leave = Math.min(leave, room / direction);
  }
  return enter < leave ? [enter, leave] : null;
}
const crosses = (a: Point, b: Point, box: Box) => inside(a, b, box) !== null;

/** The corners passed on the way along a box's edge from one point on it to another: clockwise, the other way, or by the shorter side. */
function around(box: Box, from: Point, to: Point, clockwise?: boolean): Point[] {
  const width = box.right - box.left, height = box.bottom - box.top, all = 2 * (width + height);
  // How far along the edge a point is, clockwise from the top left corner.
  const place = (point: Point) => Math.abs(point.y - box.top) < EDGE ? point.x - box.left
    : Math.abs(point.x - box.right) < EDGE ? width + point.y - box.top
    : Math.abs(point.y - box.bottom) < EDGE ? width + height + box.right - point.x
    : all - (point.y - box.top);
  const start = place(from), span = (place(to) - start + all) % all;
  const corners = ([[0, box.left, box.top], [width, box.right, box.top], [width + height, box.right, box.bottom],
    [2 * width + height, box.left, box.bottom]] as const)
    .map(([at, x, y]) => ({ after: (at - start + all) % all, x, y })).sort((a, b) => a.after - b.after);
  const passed = (clockwise ?? span <= all - span) ? corners.filter(corner => corner.after > 0 && corner.after < span)
    : corners.filter(corner => corner.after > span).reverse();
  return passed.map(({ x, y }) => ({ x, y }));
}

/** Where a ray starting inside the box reaches its boundary. */
function leaving(box: Box, origin: Point, dx: number, dy: number): Point {
  const tx = dx === 0 ? Infinity : ((dx > 0 ? box.right : box.left) - origin.x) / dx;
  const ty = dy === 0 ? Infinity : ((dy > 0 ? box.bottom : box.top) - origin.y) / dy;
  const t = Math.min(tx, ty);
  return { x: origin.x + t * dx, y: origin.y + t * dy };
}

function exit(card: RouteCard, dx: number, dy: number, offset: Point, clearance: number): Exit {
  const origin = { x: card.x + offset.x, y: (card.box.top + card.box.bottom) / 2 + offset.y };
  return { at: leaving(card.box, origin, dx, dy), out: leaving(wall(card, clearance), origin, dx, dy) };
}

/**
 * One rule for every line. Where nothing is in the way it is straight from one card's edge to the
 * other's. Where a card is in the way it leaves by a short stub, goes straight toward its other end,
 * and passes each card on that way along the card's clearance. A line's work grows with the cards
 * on its way: nothing is searched, and nothing is prepared for all lines.
 */
function router(cards: readonly RouteCard[], clearance: number) {
  const walls = cards.map(card => wall(card, clearance));
  const clear = (a: Point, b: Point) => !walls.some(wall => crosses(a, b, wall));
  return (start: Exit, end: Exit, ends: readonly RouteCard[]): Point[] => {
    // A straight line may touch the two cards it joins, and keeps the clearance from every other.
    if (!cards.some((card, index) => crosses(start.at, end.at, ends.includes(card) ? card.box : walls[index]))) {
      return [start.at, end.at];
    }
    const from = start.out, to = end.out;
    const along = (part: number): Point => ({ x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part });
    const hit = walls.flatMap(wall => crosses(from, to, wall) ? [{ wall, span: inside(from, to, wall, 0)! }] : [])
      .sort((a, b) => a.span[0] - b.span[0]);
    // Each card by its shorter side, or every card on one side of the line: the shortest of the three.
    return [undefined, true, false].map(clockwise => {
      const way = [from, ...hit.flatMap(({ wall, span }) => {
        const into = along(span[0]), out = along(span[1]);
        return [into, ...around(wall, into, out, clockwise), out];
      }), to];
      // A turn the line can do without is not drawn: from each point it goes on to the furthest it can reach.
      for (let index = 0; index + 2 < way.length; index++) {
        let next = way.length - 1;
        while (next > index + 1 && !clear(way[index], way[next])) next--;
        way.splice(index + 1, next - index - 1);
      }
      return [start.at, ...way, end.at];
    }).reduce((shortest, points) => length(points) < length(shortest) ? points : shortest);
  };
}

const length = (points: readonly Point[]) => points.slice(1).reduce((sum, point, index) => sum + distance(points[index], point), 0);

const round = (value: number) => Math.round(value * 10) / 10;

/** A line through its points, with each turn rounded. */
export function tracePath(points: readonly Point[]): string {
  let path = `M ${round(points[0].x)} ${round(points[0].y)}`;
  for (let index = 1; index < points.length - 1; index++) {
    const [before, turn, after] = [points[index - 1], points[index], points[index + 1]];
    const arriving = distance(before, turn), departing = distance(turn, after);
    const radius = Math.min(CORNER_RADIUS, arriving / 2, departing / 2);
    if (radius < .5) continue;
    const start = { x: turn.x + (before.x - turn.x) * radius / arriving, y: turn.y + (before.y - turn.y) * radius / arriving };
    const end = { x: turn.x + (after.x - turn.x) * radius / departing, y: turn.y + (after.y - turn.y) * radius / departing };
    path += ` L ${round(start.x)} ${round(start.y)} Q ${round(turn.x)} ${round(turn.y)} ${round(end.x)} ${round(end.y)}`;
  }
  const end = points[points.length - 1];
  return `${path} L ${round(end.x)} ${round(end.y)}`;
}

/** Draw the projected people and service cards. Each edge already names two distinct cards. */
export function routeGraphDrawing(nodes: readonly RouteGraphNode[], rootId: string | null,
  edges: readonly RouteGraphEdge[], containerWidth: number) {
  const { points, width } = routeGraphLayout(nodes, rootId, edges, containerWidth);
  const placed = nodes.map(person => {
    const point = points.get(person.id)!;
    return { person, x: MARGIN + CARD_WIDTH / 2 + point.x * (width - CARD_WIDTH - 2 * MARGIN) / width, y: point.y };
  }).sort((a, b) => a.y - b.y || a.x - b.x);
  const cards: RouteCard[] = [];
  for (const { person, x, y } of placed) {
    let top = Math.max(MARGIN, y - HEADER_HEIGHT / 2);
    for (const earlier of cards) {
      if (Math.abs(earlier.x - x) < CARD_WIDTH + CARD_GAP - 2) {
        top = Math.max(top, earlier.box.bottom + CARD_GAP);
      }
    }
    cards.push({ person, x, box: { left: x - CARD_WIDTH / 2 + 1, top, right: x + CARD_WIDTH / 2 - 1, bottom: top + HEADER_HEIGHT } });
  }
  const height = Math.max(0, ...cards.map(card => card.box.bottom + MARGIN));
  const byId = new Map(cards.map(card => [card.person.id, card]));
  const directions = new Set(edges.map(edge => JSON.stringify([edge.from, edge.to])));
  const outer = router(cards, CLEARANCE), inner = router(cards, CLEARANCE / 2);
  const lines = edges.map(edge => {
    const from = byId.get(edge.from)!, to = byId.get(edge.to)!;
    const dx = to.x - from.x, dy = to.box.top - from.box.top;
    const paired = directions.has(JSON.stringify([edge.to, edge.from]));
    // Travel to the right of the centre line. Opposite arrows also take distinct clearances around a blocker.
    const shift = paired ? CLEARANCE / Math.hypot(dx, dy) : 0;
    const offset = { x: -dy * shift, y: dx * shift };
    const innerLane = paired && edge.from < edge.to;
    const clearance = innerLane ? CLEARANCE / 2 : CLEARANCE;
    const route = innerLane ? inner : outer;
    return route(exit(from, dx, dy, offset, clearance), exit(to, -dx, -dy, offset, clearance), [from, to]);
  });
  return { width, height, cards, lines };
}
