import { LABEL_HEIGHT, RADIUS, routeGraphLayout, type RouteGraphEdge, type RouteGraphNode, type RoutePoint } from "./route-tree-layout";

interface Point { x: number; y: number }
interface Box { left: number; top: number; right: number; bottom: number }

function placeCard(person: RouteGraphNode, point: RoutePoint) {
  const { x, y, labelSide, labelWidth } = point;
  const box = { left: x - RADIUS, right: x + RADIUS, top: y - RADIUS, bottom: y + RADIUS };
  const left = labelSide === "left" ? box.left - labelWidth : labelSide === "right" ? box.right : x - labelWidth / 2;
  const top = labelSide === "top" ? box.top - LABEL_HEIGHT : labelSide === "bottom" ? box.bottom : y - LABEL_HEIGHT / 2;
  const label = { left, top, right: left + labelWidth, bottom: top + LABEL_HEIGHT };
  return { ...point, person, box, label };
}
type Card = ReturnType<typeof placeCard>;

// The line misses a rectangle when separated along X, Y or the line's normal.
function intersects(a: Point, b: Point, box: Box) {
  const { left, right, top, bottom } = box;
  if (Math.max(a.x, b.x) < left - 2 || Math.min(a.x, b.x) > right + 2 ||
      Math.max(a.y, b.y) < top - 2 || Math.min(a.y, b.y) > bottom + 2) return false;
  const dx = b.x - a.x, dy = b.y - a.y;
  return Math.abs(dx * (top + bottom - 2 * a.y) - dy * (left + right - 2 * a.x))
    <= Math.abs(dx) * (bottom - top + 4) + Math.abs(dy) * (right - left + 4);
}

function port(from: Point, to: Point, offset: number): Point {
  const dx = to.x - from.x, dy = to.y - from.y;
  const scale = RADIUS / Math.max(Math.abs(dx), Math.abs(dy));
  return Math.abs(dx) >= Math.abs(dy)
    ? { x: from.x + scale * dx, y: from.y + (offset ? offset * Math.sign(dx) : scale * dy) }
    : { x: from.x + (offset ? -offset * Math.sign(dy) : scale * dx), y: from.y + scale * dy };
}

export function routeGraphDrawing(nodes: readonly RouteGraphNode[], rootId: string | null,
  edges: readonly RouteGraphEdge[], containerWidth: number) {
  const { points, width, height, outline } = routeGraphLayout(nodes, rootId, edges, containerWidth);
  const cards = nodes.map(person => placeCard(person, points.get(person.id)!));
  const byId = new Map(cards.map(card => [card.person.id, card]));
  const directions = new Set(edges.map(({ from, to }) => JSON.stringify([from, to])));
  const centre = width / 2;
  const lane = Math.min(74, ...cards.filter(card => card.x !== centre).map(card => Math.abs(card.x - centre) - RADIUS - 5));
  const lines = edges.map(({ from, to }) => {
    const a = byId.get(from)!, b = byId.get(to)!;
    const offset = rootId !== null && directions.has(JSON.stringify([to, from])) ? 6 : 0;
    const start = port(a, b, offset), end = port(b, a, -offset);
    if (!cards.some(card => intersects(start, end, card.label)
      || (card !== a && card !== b && intersects(start, end, card.box)))) return [start, end];

    if (rootId === null || outline) {
      // Use the open middle of the ring, or the free side of a deep tree.
      const step = Math.sign(b.y - a.y) * Math.min(32, Math.abs(a.y - b.y) / 3);
      const inset = lane * (1 - Math.abs(a.y - b.y) / height);
      const x = outline ? 10 + offset : centre + Math.sign(a.x + b.x - width) * inset;
      const bendA = { x, y: a.y + step }, bendB = { x, y: b.y - step };
      const first = port(a, bendB, offset), last = port(b, bendB, -offset);
      if (!cards.some(card => intersects(first, bendB, card.label) || card !== a && intersects(first, bendB, card.box))) {
        return [first, bendB, last];
      }
      return [port(a, bendA, offset), bendA, bendB, last];
    }

    // Leave each layer through the gap beside its labels. Spread branches
    // vertically so a waiting link and a ready one can leave the same node.
    const exit = (card: Card, peer: Card, shift: number) => {
      const side = Math.sign(peer.x - card.x) || (card.x > centre ? -1 : 1);
      const dy = peer.y - card.y;
      const y = card.y + 14 * dy / (64 + Math.abs(dy)) + shift;
      const x = card.x + side * (card.labelWidth / 2 + 6) + offset / 2;
      return [{ x: card.x + side * RADIUS, y }, { x, y }];
    };
    const [first, left] = exit(a, b, offset), [last, right] = exit(b, a, -offset);
    if (!cards.some(card => intersects(left, right, card.box) || intersects(left, right, card.label))) {
      return [first, left, right, last];
    }
    const y = first.y + last.y < height ? 6 + offset / 2 : height - 6 + offset / 2;
    return [first, left, { x: left.x, y }, { x: right.x, y }, right, last];
  });
  return { width, height, cards, lines };
}

const CORNER_RADIUS = 8;
const round1 = (value: number) => Math.round(value * 10) / 10;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Trace a link with rounded bends. */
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
