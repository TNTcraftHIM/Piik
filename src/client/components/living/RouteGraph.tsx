import { memo, useId } from "react";
import { useElementWidth } from "../../lib/use-element-width";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { PawnSvg } from "./Pawn";
import { participantColor } from "./participant-color";
import { CARD_WIDTH, HEADER_HEIGHT, routeGraphDrawing, tracePath } from "./route-graph-drawing";
import type { RouteGraphNode, RouteGraphEdge } from "./route-tree-layout";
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
  const representatives = people.map(([first, ...others]) => ({
    ...first, host: first.host || others.some(node => node.host),
    you: first.you || others.some(node => node.you),
  }));
  const links = new Map<string, RouteGraphEdge>();
  const drawable = edges.filter(edge => edge.from !== edge.to && owner.has(edge.from) && owner.has(edge.to));
  for (const edge of drawable) {
    const from = owner.get(edge.from)!, to = owner.get(edge.to)!;
    if (from === to) continue;
    const key = JSON.stringify(undirected && from > to ? [to, from] : [from, to]);
    const previous = links.get(key);
    if (!previous || edge.selected && !previous.selected) {
      links.set(key, { ...edge, from, to });
    } else if (edge.selected && previous.selected) {
      previous.ready = undirected ? previous.ready || edge.ready : previous.ready && edge.ready;
    }
  }
  const visible = [...links.values()];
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
        className={`lr-route-edge is-${edge.route ?? "p2p"}${edge.selected && edge.ready ? "" : " is-pending"}${edge.presentation ? " is-presentation" : ""}`}
        markerEnd={undirected ? undefined : `url(#${arrowId})`} />)}
      {cards.map(({ person, x, box }) => <g key={person.id}>
        <foreignObject x={x - CARD_WIDTH / 2 + 2} y={box.top + 1} width={CARD_WIDTH - 4} height={HEADER_HEIGHT - 1}>
          <div className="c3-route-person" data-you={person.you || undefined}
            data-service={person.kind === "sfu" || undefined}>
            {person.kind === "person" && <PawnSvg centered color={participantColor(person.identity ?? person.id)} identity={person.identity}
              host={person.host} avatar={person.avatar} />}
            {person.kind === "sfu" && <Glyph name="server" size={20} />}
            {person.kind === "endpoint" && <Glyph name="link" size={17} />}
            <span title={person.label}>{person.label}</span>
            {(["app", "webpage"] as const).map(kind => groups.get(
              `person:${person.identity}`
            )?.some(node => node.endpointKind === kind) &&
              <Glyph key={kind} name={kind === "app" ? "display" : "globe"} size={12} />)}
          </div>
        </foreignObject>
      </g>)}
    </svg>}
    <details><summary>{t("host.details")}</summary><ul>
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
    </ul></details>
  </div>;
});
