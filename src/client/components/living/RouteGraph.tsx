import { memo, useId } from "react";
import { useElementWidth } from "../../lib/use-element-width";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { PawnSvg } from "./Pawn";
import { participantColor } from "./participant-color";
import { routeGraphLayout, type RouteGraphNode, type RouteGraphEdge } from "./route-tree-layout";
export type { RouteGraphNode, RouteGraphEdge } from "./route-tree-layout";

const CARD_WIDTH = 122;
const HEADER_HEIGHT = 38;
const BADGE_WIDTH = 54;
const BADGE_HEIGHT = 22;
// A person's own two endpoints are joined by a shallow arc, and a line to another person dips under
// that arc, so the two never run together.
const LOCAL_BEND = 16;
const REMOTE_BEND = 36;
/** The room kept under a card that has lines below it: the deepest a line dips, and a margin. */
const UNDER_CARD = 34;
/** A line meets an endpoint this far under its card, so that line and arrow stay outside the border. */
const BADGE_CLEARANCE = 2;
/** A line that leaves a card's lower edge keeps clear of its rounded corners. */
const CORNER_CLEARANCE = 14;
/** A line that passes a card's side on its way under it stays this far from the card. */
const SIDE_CLEARANCE = 10;

export function connectionEndpointIcon(kind: RouteGraphNode["endpointKind"]) {
  if (kind === "app") return "display";
  if (kind === "webpage") return "window";
  return "link";
}

function fullLabel(node: RouteGraphNode): string {
  return node.endpointLabel ? `${node.label} (${node.endpointLabel})` : node.label;
}

interface Point { x: number; y: number }
interface Card { left: number; right: number; bottom: number }
/** An endpoint's port carries its person's card, which a line to it has to pass around. */
interface Port extends Point { group: RouteGraphNode; halfWidth: number; halfHeight: number; card?: Card }
/** A point a line passes, with the handles that shape the curve into and out of it. */
interface Knot { at: Point; into: Point; out: Point }

function portBoundary(port: Port, other: Point): Point {
  const dx = other.x - port.x, dy = other.y - port.y;
  const scale = 1 / Math.max(Math.abs(dx) / port.halfWidth, Math.abs(dy) / port.halfHeight);
  return { x: port.x + dx * scale, y: port.y + dy * scale };
}

function connectionPath(from: Port, to: Port, center: number): string {
  if (from.group !== to.group && !from.card && !to.card && Math.abs(from.x - to.x) < 1) {
    const side = from.x < center ? 1 : -1;
    const x = from.x + side * from.halfWidth;
    const bend = x + side * Math.min(34, Math.abs(from.y - to.y) / 3);
    return `M ${x} ${from.y} C ${bend} ${from.y} ${bend} ${to.y} ${x} ${to.y}`;
  }
  const bend = from.group === to.group ? LOCAL_BEND : REMOTE_BEND;
  // An endpoint sits inside its person's card. A line to it runs under the card and comes up to it,
  // and the card at the other end aims at that point under it, so the line crosses neither card.
  const under = (port: Port): Point => ({ x: port.x, y: port.y + port.halfHeight + BADGE_CLEARANCE });
  const down = (at: Point, by = bend): Point => ({ x: at.x, y: at.y + by });
  // A line that comes from above an endpoint's card, within its width, passes the nearer side first.
  const side = (port: Port, other: Point): Point | null => {
    const card = port.card!;
    if (from.group === to.group || other.y >= card.bottom) return null;
    if (other.x <= card.left - SIDE_CLEARANCE || other.x >= card.right + SIDE_CLEARANCE) return null;
    const left = other.x - card.left < card.right - other.x;
    return { x: left ? card.left - SIDE_CLEARANCE : card.right + SIDE_CLEARANCE, y: card.bottom + BADGE_CLEARANCE + bend / 2 };
  };
  const reference = (port: Port): Point => port.card ? under(port) : port;
  const fromSide = from.card ? side(from, reference(to)) : null, toSide = to.card ? side(to, reference(from)) : null;
  // Where a line meets this end, and whether it hangs under the card there.
  const end = (port: Port, other: Port, passing: Point | null): [Point, boolean] => {
    if (port.card) return [under(port), true];
    if (!other.card) return [portBoundary(port, other), false];
    const aim = passing ?? down(under(other));
    const point = portBoundary(port, aim);
    if (point.y < port.y + port.halfHeight - .5) return [point, false];
    // Toward a side it has to pass, the line drops straight from above that side where the card reaches.
    const reach = port.halfWidth - CORNER_CLEARANCE;
    return [{ x: Math.max(port.x - reach, Math.min(port.x + reach, passing ? aim.x : point.x)), y: point.y }, true];
  };
  const [start, startsDown] = end(from, to, toSide), [finish, endsDown] = end(to, from, fromSide);
  // Two ends that both hang under their cards share the lower depth, so the line clears both.
  const depth = startsDown && endsDown && !fromSide && !toSide ? Math.max(start.y, finish.y) + bend : null;
  // A handle is no longer than half the way to what lies below it, or the line would turn back.
  const handle = (at: Point, hangs: boolean, next: Point): Point => !hangs ? at
    : { x: at.x, y: depth ?? at.y + (next.y > at.y ? Math.min(bend, (next.y - at.y) / 2) : bend) };
  const knots: Knot[] = [{ at: start, into: start, out: handle(start, startsDown, fromSide ?? toSide ?? finish) }];
  // Past a side the line runs straight down or up for a stretch before it turns.
  const pass = (at: Point, neighbour: Point, descending: boolean) => {
    const straight = Math.max(8, Math.min(40, Math.abs(at.y - neighbour.y) / 2));
    const far = { x: at.x, y: at.y - straight }, near = down(at, bend / 2);
    knots.push(descending ? { at, into: far, out: near } : { at, into: near, out: far });
  };
  if (fromSide) pass(fromSide, toSide ?? finish, false);
  if (toSide) pass(toSide, fromSide ?? start, true);
  knots.push({ at: finish, into: handle(finish, endsDown, toSide ?? fromSide ?? start), out: finish });
  return knots.slice(1).reduce((path, knot, index) =>
    `${path} C ${knots[index].out.x} ${knots[index].out.y} ${knot.into.x} ${knot.into.y} ${knot.at.x} ${knot.at.y}`,
  `M ${start.x} ${start.y}`);
}

/** Lay out people while retaining each actual connection and its endpoint anchors. */
export const RouteGraph = memo(function RouteGraph({ nodes, rootId, edges, emptyLabel, label }: {
  nodes: readonly RouteGraphNode[];
  rootId: string | null;
  edges: readonly RouteGraphEdge[];
  emptyLabel?: string;
  label?: string;
}) {
  const { t } = useCopy();
  const titleId = useId();
  const arrowId = useId();
  const [routeRef, containerWidth] = useElementWidth(640);
  const undirected = rootId === null;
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
  const ports = new Map<string, Port>();
  // A person without endpoints has a line under the card when the other end is an endpoint.
  const endpointPeers = new Set(drawable.flatMap(edge => [[edge.from, edge.to], [edge.to, edge.from]])
    .filter(([, other]) => !!groupByNode.get(other)!.endpointLabel).map(([node]) => groupByNode.get(node)!.id));
  const cards = people.map(members => {
    const person = members[0];
    const point = layout.points.get(person.id)!;
    const contacts = person.endpointLabel ? members : [];
    const height = HEADER_HEIGHT + Math.ceil(contacts.length / 2) * BADGE_HEIGHT;
    const x = CARD_WIDTH / 2 + point.x * (width - CARD_WIDTH) / width;
    const linesBelow = contacts.length > 0 || endpointPeers.has(person.id);
    return { members, person, contacts, height, gap: linesBelow ? UNDER_CARD : 14, x, y: point.y };
  }).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const [index, card] of cards.entries()) {
    card.y = Math.max(6, card.y - HEADER_HEIGHT / 2);
    for (const earlier of cards.slice(0, index)) {
      if (Math.abs(earlier.x - card.x) < CARD_WIDTH + 12) {
        card.y = Math.max(card.y, earlier.y + earlier.height + earlier.gap);
      }
    }
    const { person, contacts, x, y } = card;
    if (!contacts.length) ports.set(person.id, { group: person, x, y: y + HEADER_HEIGHT / 2,
      halfWidth: CARD_WIDTH / 2, halfHeight: HEADER_HEIGHT / 2 });
    contacts.forEach((node, index) => {
      const paired = index - index % 2 + 1 < contacts.length;
      ports.set(node.id, { group: person, x: x + (paired ? (index % 2 ? 1 : -1) * 29 : 0),
        y: y + HEADER_HEIGHT + BADGE_HEIGHT * (Math.floor(index / 2) + .5),
        halfWidth: BADGE_WIDTH / 2, halfHeight: 10,
        card: { left: x - CARD_WIDTH / 2 + 1, right: x + CARD_WIDTH / 2 - 1, bottom: y + card.height } });
    });
  }
  const height = Math.max(0, ...cards.map(card => card.y + card.height + UNDER_CARD));
  const graphLabel = label ?? t("host.topology");
  return <div ref={routeRef} className="lr-route" role="group" aria-labelledby={titleId} tabIndex={0}>
    <span id={titleId} className="visually-hidden">{graphLabel}</span>
    {!drawable.length && <p className="lr-route-idle">{emptyLabel ?? t("host.topology.idle")}</p>}
    {!!cards.length && <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" style={{ maxWidth: width }}>
      {!undirected && <defs>
        <marker id={arrowId} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="4" markerHeight="4" orient="auto">
          <path d="M0 0L8 4L0 8Z" fill="context-stroke" />
        </marker>
      </defs>}
      {cards.map(({ person, height, x, y }) => <rect key={person.id} className="c3-route-card"
        x={x - CARD_WIDTH / 2 + 1} y={y} width={CARD_WIDTH - 2} height={height} rx="8" />)}
      {drawable.map((edge, index) => <path key={index} d={connectionPath(ports.get(edge.from)!, ports.get(edge.to)!, width / 2)}
        className={`lr-route-edge is-${edge.route ?? "p2p"}${edge.selected && edge.ready ? "" : " is-pending"}${edge.presentation ? " is-presentation" : ""}`}
        markerEnd={undirected ? undefined : `url(#${arrowId})`} />)}
      {cards.map(({ person, members, contacts, x, y }) => <g key={person.id}>
        <foreignObject x={x - CARD_WIDTH / 2 + 2} y={y + 1} width={CARD_WIDTH - 4} height={HEADER_HEIGHT - 1}>
          <div className="c3-route-person" data-you={!contacts.length && person.you || undefined}
            data-service={person.kind === "sfu" || undefined}>
            {person.kind === "person" && <PawnSvg centered color={participantColor(person.identity ?? person.id)} identity={person.identity}
              host={members.some(node => node.host)} avatar={person.avatar} />}
            {person.kind === "sfu" && <Glyph name="server" size={20} />}
            {person.kind === "endpoint" && <Glyph name="link" size={17} />}
            <span title={person.label}>{person.label}</span>
          </div>
        </foreignObject>
        {contacts.map(node => {
          const port = ports.get(node.id)!;
          return <foreignObject key={node.id} x={port.x - port.halfWidth} y={port.y - port.halfHeight}
            width={port.halfWidth * 2} height={port.halfHeight * 2}>
            <div className="c3-route-endpoint" title={node.endpointLabel} data-you={node.you || undefined}>
              <Glyph name={connectionEndpointIcon(node.endpointKind)} size={13} />
              {node.endpointNumber}
            </div>
          </foreignObject>;
        })}
      </g>)}
    </svg>}
    <ul className="visually-hidden">
      {people.map(members => {
        const [person] = members;
        const describe = (node: RouteGraphNode) => <>
          {node.endpointLabel ?? node.label}
          {node.host ? ` · ${t("common.host")}` : ""}{node.you ? ` · ${t("channel.user.you")}` : ""}
          {drawable.filter(edge => edge.to === node.id || (undirected && edge.from === node.id)).map((edge, index) => <span key={index}>
            {index ? ", " : " "}{undirected ? "↔" : "←"} {fullLabel(byId.get(edge.to === node.id ? edge.from : edge.to)!)}
            {undirected ? (edge.ready ? ` · ${t("state.peer.connected")}` : "")
              : ` · ${t(edge.presentation ? "connection.localDisplay" : edge.route === "sfu" ? "state.route.sfu" : "state.route.p2p")}`}
            {edge.selected && edge.ready ? "" : ` · ${t("host.topology.pending")}`}
          </span>)}
        </>;
        return <li key={person.id}>{members.length > 1 || person.endpointLabel
          ? <>{person.label}<ul>{members.map(node => <li key={node.id}>{describe(node)}</li>)}</ul></>
          : describe(person)}</li>;
      })}
    </ul>
  </div>;
});
