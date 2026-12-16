import { memo, useId, useMemo, useState, type KeyboardEvent } from "react";
import { useElementWidth } from "../../lib/use-element-width";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { PawnSvg } from "./Pawn";
import { participantColor } from "./participant-color";
import { routeGraphDrawing, tracePath } from "./route-graph-drawing";
import { RADIUS, mergeRouteEdges, type RouteGraphNode, type RouteGraphEdge } from "./route-tree-layout";
export type { RouteGraphNode, RouteGraphEdge } from "./route-tree-layout";

function fullLabel(node: RouteGraphNode): string {
  return node.endpointLabel ? `${node.label} (${node.endpointLabel})` : node.label;
}

function describeNode(
  node: RouteGraphNode,
  role: string,
  drawable: readonly RouteGraphEdge[],
  byId: ReadonlyMap<string, RouteGraphNode>,
  undirected: boolean,
  includeOutgoing: boolean,
  t: (key: CopyKey) => string,
): string {
  const head = `${node.endpointLabel ?? node.label}${role}${node.you ? ` · ${t("channel.user.you")}` : ""}`;
  const routes = drawable
    .filter(edge => edge.to === node.id || ((undirected || includeOutgoing) && edge.from === node.id))
    .map(edge => {
      const arrow = undirected ? "↔" : edge.to === node.id ? "←" : "→";
      const peer = fullLabel(byId.get(edge.to === node.id ? edge.from : edge.to)!);
      const route = undirected ? (edge.ready ? ` · ${t("state.peer.connected")}` : "")
        : edge.route === "sfu" ? "" : ` · ${t("state.route.p2p")}`;
      const pending = edge.selected && edge.ready ? "" : ` · ${t("host.topology.pending")}`;
      return `${arrow} ${peer}${route}${pending}`;
    });
  return routes.length ? `${head} ${routes.join(", ")}` : head;
}

function describeParticipant(
  members: readonly RouteGraphNode[],
  drawable: readonly RouteGraphEdge[],
  byId: ReadonlyMap<string, RouteGraphNode>,
  undirected: boolean,
  t: (key: CopyKey) => string,
): string {
  const [person] = members;
  const role = person.owner ? ` · ${t("channel.user.roomOwner")}` : "";
  return members.length > 1 || person.endpointLabel
    ? `${person.label}${role} · ${members.map(node => describeNode(node, "", drawable, byId, undirected, true, t)).join("; ")}`
    : describeNode(person, role, drawable, byId, undirected, true, t);
}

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
  const [emphasis, setEmphasis] = useState<{ id: string; source: "pointer" | "keyboard" | "selected" } | null>(null);
  const undirected = rootId === null;

  // Separate geometry from transient pointer/keyboard emphasis.
  const geometry = useMemo(() => {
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
    const paths = lines.map(tracePath);
    // Keep confirmed links in front at crossings.
    const paintOrder = visible.map((edge, index) => ({ edge, index, confirmed: edge.selected && edge.ready }))
      .sort((a, b) => Number(a.confirmed) - Number(b.confirmed) || a.index - b.index);
    return { byId, people, drawable, visible, width, height, cards, paths, paintOrder };
  }, [nodes, rootId, edges, undirected, containerWidth]);

  const { byId, people, drawable, visible, width, height, cards, paths, paintOrder } = geometry;
  const activeEmphasis = emphasis && cards.some(card => card.person.id === emphasis.id) ? emphasis : null;
  const activeId = activeEmphasis?.id ?? null;
  const relatedNodes = useMemo(() => activeId
    ? new Set<string>([activeId, ...visible.flatMap(edge => edge.from === activeId ? [edge.to] : edge.to === activeId ? [edge.from] : [])])
    : null, [activeId, visible]);
  const activeMembers = activeId
    ? people.find(([first]) => first.id === activeId)
    : undefined;
  const description = activeMembers
    ? describeParticipant(activeMembers, drawable, byId, undirected, t)
    : "";

  const onGraphKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || !cards.length) return;
    if (event.key === "Escape") {
      if (activeId) { event.preventDefault(); setEmphasis(null); }
      return;
    }
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const current = activeId ? cards.findIndex(card => card.person.id === activeId) : -1;
    const next = current === -1 ? (step > 0 ? 0 : cards.length - 1) : (current + step + cards.length) % cards.length;
    setEmphasis({ id: cards[next].person.id, source: "keyboard" });
  };

  const graphLabel = label ?? t("host.topology");
  return <div ref={routeRef} className="lr-route" role="group" aria-labelledby={titleId} tabIndex={0}
    onKeyDown={onGraphKeyDown}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setEmphasis(null); }}>
    <span id={titleId} className="visually-hidden">{graphLabel}</span>
    <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{activeEmphasis?.source === "keyboard" ? description : ""}</span>
    {!drawable.length && <p className="lr-route-idle">{emptyLabel ?? t("host.topology.idle")}</p>}
    {!!cards.length && <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true"
      style={{ maxWidth: width }} data-focus-active={activeId ? "true" : undefined}
      onMouseLeave={() => setEmphasis(current => current?.source === "pointer" ? null : current)}>
      {!undirected && <defs>
        <marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="4.8" markerHeight="4.8" orient="auto">
          <path d="M1.2 1.8 L9 5 L1.2 8.2 L3.1 5 Z" fill="context-stroke" />
        </marker>
      </defs>}
      <g className="c3-route-nodes">
        {cards.map(({ person, x, y, box, label, labelSide }) => <g key={person.id} className="c3-route-node"
          data-you={person.you || undefined}
          data-service={person.kind === "sfu" || undefined}
          data-active={activeId === person.id ? "true" : undefined}
          data-selected={activeId === person.id && activeEmphasis?.source === "selected" || undefined}
          data-related={relatedNodes?.has(person.id) ? "true" : undefined}
          onClick={() => setEmphasis(current => current?.source === "selected" && current.id === person.id
            ? null : { id: person.id, source: "selected" })}
          onMouseEnter={() => setEmphasis(current => current?.source === "selected" && current.id === person.id
            ? current : { id: person.id, source: "pointer" })}
          onMouseLeave={() => setEmphasis(current => current?.source === "pointer" && current.id === person.id ? null : current)}>
          <circle className="c3-route-card" cx={x} cy={y} r={RADIUS} />
          <foreignObject x={box.left + 1} y={box.top + 1} width={box.right - box.left - 2} height={box.bottom - box.top - 2}>
            <div className="c3-route-person">
              {person.kind === "person" && <PawnSvg centered color={participantColor(person.identity ?? person.id)} identity={person.identity}
                host={person.owner} avatar={person.avatar} />}
              {person.kind === "sfu" && <Glyph name="server" size={25} />}
              {person.kind === "endpoint" && <Glyph name="link" size={23} />}
            </div>
          </foreignObject>
          <foreignObject x={label.left} y={label.top} width={label.right - label.left} height={label.bottom - label.top}>
            <div className="c3-route-name" data-side={labelSide}>
              <span className="c3-route-person-label">{person.label}</span>
            </div>
          </foreignObject>
        </g>)}
      </g>
      <g className="c3-route-edges">
        {paintOrder.map(({ edge, index, confirmed }) => {
          const related = activeId ? edge.from === activeId || edge.to === activeId : undefined;
          return <g key={index} className="c3-route-edge-item" data-related={related ? "true" : undefined}>
            {confirmed && <path d={paths[index]} className="lr-route-bridge" />}
            <path d={paths[index]}
              className={`lr-route-edge is-${edge.route ?? "p2p"}${confirmed ? "" : " is-pending"}`}
              markerEnd={undirected ? undefined : `url(#${arrowId})`} />
          </g>;
        })}
      </g>
    </svg>}
    {description && <p className="c3-route-description" aria-hidden="true">{description}</p>}
    {!!people.length && <ul className="visually-hidden">
      {people.map(members => {
        const [person] = members;
        // Ownership is the person's: read once, beside the name, however many connections follow.
        const role = person.owner ? ` · ${t("channel.user.roomOwner")}` : "";
        return <li key={person.id}>{members.length > 1 || person.endpointLabel
          ? <>{person.label}{role}<ul>{members.map(node => <li key={node.id}>{describeNode(node, "", drawable, byId, undirected, false, t)}</li>)}</ul></>
          : describeNode(person, role, drawable, byId, undirected, false, t)}</li>;
      })}
    </ul>}
  </div>;
});
