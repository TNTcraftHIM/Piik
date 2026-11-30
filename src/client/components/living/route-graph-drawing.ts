import { routeGraphLayout, type RouteGraphEdge, type RouteGraphNode } from "./route-tree-layout";

export const CARD_WIDTH = 122;
export const HEADER_HEIGHT = 38;
export const BADGE_WIDTH = 54;
export const BADGE_HEIGHT = 22;
const BADGE_OFFSET = 29;
/** How far a line keeps from a card, and so the length of the stub that joins it to one. */
const CLEARANCE = 6;
/** A person's own two endpoints are joined this far under their card. */
const BRACKET = CLEARANCE;
/** Under a card with endpoints every other line keeps further away, and leaves that lane to the bracket. */
const UNDER_ENDPOINTS = 2 * CLEARANCE;
/** Room under a card with endpoints for the lines that reach them and the lines that pass. */
const ENDPOINT_GAP = UNDER_ENDPOINTS + CLEARANCE + 4;
/** Room under a card without endpoints, and beside any card: two clearances and no less. */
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
  members: RouteGraphNode[];
  /** The endpoints drawn in the card: every member of a person who has them, else none. */
  contacts: RouteGraphNode[];
  x: number;
  box: Box;
}
/** One end of a line: a person's card, or one endpoint drawn inside it. */
interface Port {
  card: RouteCard;
  badge?: Point & { side: -1 | 0 | 1; last: boolean };
}
/** Where a line may meet a card: a point on the card's edge, and the point a clearance out from it. */
interface Exit { at: Point; out: Point }

/** The space around a card that no line enters except to end at the card. */
const wall = ({ box, contacts }: RouteCard): Box => ({ left: box.left - CLEARANCE, top: box.top - CLEARANCE,
  right: box.right + CLEARANCE, bottom: box.bottom + (contacts.length ? UNDER_ENDPOINTS : CLEARANCE) });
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

/** The point where the way from a box's centre toward another point leaves the box. */
function leaving(box: Box, toward: Point): Point {
  const centre = { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
  const dx = toward.x - centre.x, dy = toward.y - centre.y;
  if (!dx && !dy) return { x: centre.x, y: box.bottom };
  const scale = 1 / Math.max(Math.abs(dx) / ((box.right - box.left) / 2), Math.abs(dy) / ((box.bottom - box.top) / 2));
  return { x: centre.x + dx * scale, y: centre.y + dy * scale };
}

const reference = (port: Port): Point => port.badge
  ?? { x: (port.card.box.left + port.card.box.right) / 2, y: (port.card.box.top + port.card.box.bottom) / 2 };

/**
 * A card without endpoints meets a line where the way to the other end leaves it. An endpoint meets
 * one at the nearest edge of its person's card: under it when it is in the last row, and at the
 * card's side when it is the outer one of a pair. So a line reaches an endpoint from outside the card.
 */
function exits(port: Port, toward: Point): Exit[] {
  const { box } = port.card;
  if (!port.badge) return [{ at: leaving(box, toward), out: leaving(wall(port.card), toward) }];
  const { x, y, side, last } = port.badge;
  const found: Exit[] = [];
  if (last) found.push({ at: { x, y: box.bottom }, out: { x, y: box.bottom + UNDER_ENDPOINTS } });
  if (side < 0) found.push({ at: { x: box.left, y }, out: { x: box.left - CLEARANCE, y } });
  if (side > 0) found.push({ at: { x: box.right, y }, out: { x: box.right + CLEARANCE, y } });
  return found;
}

/**
 * One rule for every line. Where nothing is in the way it is straight from one card's edge to the
 * other's. Where a card is in the way it leaves by a short stub, goes straight toward its other end,
 * and passes each card on that way along the card's clearance. A line's work grows with the cards
 * on its way: nothing is searched, and nothing is prepared for all lines.
 */
function router(cards: readonly RouteCard[]) {
  const walls = cards.map(wall);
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

/** Lay out people as cards, and every actual connection as a line between the endpoints it joins. */
export function routeGraphDrawing(nodes: readonly RouteGraphNode[], rootId: string | null,
  edges: readonly RouteGraphEdge[], containerWidth: number) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const groups = new Map<string, RouteGraphNode[]>();
  const groupByNode = new Map<string, RouteGraphNode>();
  for (const node of nodes) {
    const identity = node.kind === "person" && node.identity ? `person:${node.identity}` : `node:${node.id}`;
    const members = groups.get(identity);
    if (members) members.push(node);
    else groups.set(identity, [node]);
    groupByNode.set(node.id, members?.[0] ?? node);
  }
  const people = [...groups.values()];
  const drawable = edges.filter(edge => edge.from !== edge.to && byId.has(edge.from) && byId.has(edge.to));
  const layoutEdges = drawable.flatMap(edge => {
    const from = groupByNode.get(edge.from)!, to = groupByNode.get(edge.to)!;
    return from === to ? [] : [{ ...edge, from: from.id, to: to.id }];
  });
  const layout = routeGraphLayout(people.map(([person]) => person), rootId === null ? null : groupByNode.get(rootId)?.id ?? rootId,
    layoutEdges, containerWidth);
  const width = layout.width;
  const placed = people.map(members => {
    const person = members[0];
    const point = layout.points.get(person.id)!;
    const contacts = person.endpointLabel ? members : [];
    return { person, members, contacts, height: HEADER_HEIGHT + Math.ceil(contacts.length / 2) * BADGE_HEIGHT,
      x: MARGIN + CARD_WIDTH / 2 + point.x * (width - CARD_WIDTH - 2 * MARGIN) / width, y: point.y };
  }).sort((a, b) => a.y - b.y || a.x - b.x);
  const cards: RouteCard[] = [];
  const ports = new Map<string, Port>();
  for (const { person, members, contacts, height, x, y } of placed) {
    let top = Math.max(MARGIN, y - HEADER_HEIGHT / 2);
    for (const earlier of cards) {
      if (Math.abs(earlier.x - x) < CARD_WIDTH + CARD_GAP - 2) {
        top = Math.max(top, earlier.box.bottom + (earlier.contacts.length ? ENDPOINT_GAP : CARD_GAP));
      }
    }
    const card: RouteCard = { person, members, contacts, x,
      box: { left: x - CARD_WIDTH / 2 + 1, top, right: x + CARD_WIDTH / 2 - 1, bottom: top + height } };
    cards.push(card);
    if (!contacts.length) ports.set(person.id, { card });
    const rows = Math.ceil(contacts.length / 2);
    contacts.forEach((node, index) => {
      const paired = index - index % 2 + 1 < contacts.length;
      const side = paired ? (index % 2 ? 1 : -1) : 0;
      const row = Math.floor(index / 2);
      ports.set(node.id, { card, badge: { x: x + side * BADGE_OFFSET, y: top + HEADER_HEIGHT + BADGE_HEIGHT * (row + .5),
        side, last: row === rows - 1 } });
    });
  }
  const height = Math.max(0, ...cards.map(card => wall(card).bottom + 2));
  const route = router(cards);
  const lines = drawable.map(edge => {
    const from = ports.get(edge.from)!, to = ports.get(edge.to)!;
    if (from.card === to.card && from.badge?.last && to.badge?.last) {
      const under = from.card.box.bottom + BRACKET;
      return [{ x: from.badge.x, y: from.card.box.bottom }, { x: from.badge.x, y: under },
        { x: to.badge.x, y: under }, { x: to.badge.x, y: to.card.box.bottom }];
    }
    const ways = exits(from, reference(to)).flatMap(start => exits(to, reference(from)).map(end =>
      route(start, end, [from.card, to.card])));
    return ways.reduce((shortest, points) => length(points) < length(shortest) ? points : shortest);
  });
  return { width, height, people, cards, ports, drawable, lines };
}
