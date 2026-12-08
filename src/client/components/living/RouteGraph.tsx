import { DisclosureSummary } from "./primitives";
import { memo, useId } from "react";
import { useElementWidth } from "../../lib/use-element-width";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { PawnSvg } from "./Pawn";
import { participantColor } from "./participant-color";
import { CARD_WIDTH, HEADER_HEIGHT, routeGraphDrawing, tracePath } from "./route-graph-drawing";
import { mergeRouteEdges, type RouteGraphNode, type RouteGraphEdge } from "./route-tree-layout";
export type { RouteGraphNode, RouteGraphEdge } from "./route-tree-layout";

function fullLabel(node: RouteGraphNode): string {
  return node.endpointLabel ? `${node.label} (${node.endpointLabel})` : node.label;
}

/** People as cards, and each actual connection as a line that goes round every card. */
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
  const owner = new Map<string, string>();
  for (const node of nodes) {
    const key = node.kind === "person" && node.identity ? `person:${node.identity}` : `node:${node.id}`;
    const members = groups.get(key) ?? [];
    members.push(node);
    groups.set(key, members);
    owner.set(node.id, members[0].id);
  }
  const people = [...groups.values()];
  const representatives = people.map(([first, ...others]) => ({ ...first, you: first.you || others.some(node => node.you) }));
  const drawable = edges.filter(edge => edge.from !== edge.to && owner.has(edge.from) && owner.has(edge.to));
  const visible = mergeRouteEdges(drawable, undirected, id => owner.get(id));
  const { width, height, cards, lines } = routeGraphDrawing(representatives,
    rootId && owner.get(rootId) || null, visible, containerWidth);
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
      {cards.map(({ person, box }) => <rect key={person.id} className="c3-route-card"
        x={box.left} y={box.top} width={box.right - box.left} height={box.bottom - box.top} rx="8" />)}
      {visible.map((edge, index) => <path key={index} d={tracePath(lines[index])}
        className={`lr-route-edge is-${edge.route ?? "p2p"}${edge.selected && edge.ready ? "" : " is-pending"}`}
        markerEnd={undirected ? undefined : `url(#${arrowId})`} />)}
      {cards.map(({ person, x, box }) => <g key={person.id}>
        <foreignObject x={x - CARD_WIDTH / 2 + 2} y={box.top + 1} width={CARD_WIDTH - 4} height={HEADER_HEIGHT - 1}>
          <div className="c3-route-person" data-you={person.you || undefined}
            data-service={person.kind === "sfu" || undefined}>
            {person.kind === "person" && <PawnSvg centered color={participantColor(person.identity ?? person.id)} identity={person.identity}
              host={person.owner} avatar={person.avatar} />}
            {person.kind === "sfu" && <Glyph name="server" size={20} />}
            {person.kind === "endpoint" && <Glyph name="link" size={17} />}
            <span title={person.label}>{person.label}</span>
          </div>
        </foreignObject>
      </g>)}
    </svg>}
    <details><DisclosureSummary>{t("host.details")}</DisclosureSummary><ul>
      {people.map(members => {
        const [person] = members;
        // Ownership is the person's: read once, beside the name, however many connections follow.
        const role = person.owner ? ` · ${t("channel.user.roomOwner")}` : "";
        const describe = (node: RouteGraphNode, named: boolean) => <>
          {node.endpointLabel ?? node.label}{named ? role : ""}{node.you ? ` · ${t("channel.user.you")}` : ""}
          {drawable.filter(edge => edge.to === node.id || (undirected && edge.from === node.id)).map((edge, index) => <span key={index}>
            {index ? ", " : " "}{undirected ? "↔" : "←"} {fullLabel(byId.get(edge.to === node.id ? edge.from : edge.to)!)}
            {undirected ? (edge.ready ? ` · ${t("state.peer.connected")}` : "")
              : ` · ${t(edge.route === "sfu" ? "state.route.sfu" : "state.route.p2p")}`}
            {edge.selected && edge.ready ? "" : ` · ${t("host.topology.pending")}`}
          </span>)}
        </>;
        return <li key={person.id}>{members.length > 1 || person.endpointLabel
          ? <>{person.label}{role}<ul>{members.map(node => <li key={node.id}>{describe(node, false)}</li>)}</ul></>
          : describe(person, true)}</li>;
      })}
    </ul></details>
  </div>;
});
