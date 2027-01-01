import { memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { useElementWidth } from "../../lib/use-element-size";
import { joinItems, joinSentences, useCopy, type Copy, type CopyKey } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { PawnSvg } from "./Pawn";
import { participantColor } from "./participant-color";
import { routeGraphDrawing, tracePath } from "./route-graph-drawing";
import { RADIUS, mergeRouteEdges, type RouteGraphNode, type RouteGraphEdge } from "./route-tree-layout";
export type { RouteGraphNode, RouteGraphEdge } from "./route-tree-layout";

function describeParticipant(
  members: readonly RouteGraphNode[],
  drawable: readonly RouteGraphEdge[],
  byId: ReadonlyMap<string, RouteGraphNode>,
  undirected: boolean,
  includeOutgoing: boolean,
  { lang, t }: Copy,
  list: Intl.ListFormat | null,
): string {
  const [person] = members;
  const clauses = (parts: string[]) => lang === "ja" ? parts.join("。") : joinSentences(lang, parts);
  const qualify = (name: string, detail: string) => detail ? t("host.topology.qualify", { detail, name }) : name;
  const label = (node: RouteGraphNode) => !undirected && node.kind === "sfu" ? t("host.topology.relay") : node.label;
  const role = person.owner ? t("channel.user.roomOwner") : "";
  const connections = members.map(node => {
    const details = [role, node.you ? t("channel.user.you") : ""].filter(Boolean);
    const subject = node.endpointLabel
      ? node.you ? t("host.topology.mine", { endpoint: node.endpointLabel }) : node.endpointLabel
      : qualify(label(node), joinItems(lang, details));
    const groups = new Map<CopyKey, string[]>();
    for (const edge of drawable) {
      const incoming = edge.to === node.id;
      if (!incoming && (edge.from !== node.id || !(undirected || includeOutgoing))) continue;
      const peer = byId.get(incoming ? edge.from : edge.to)!;
      const ready = edge.selected && edge.ready;
      let key: CopyKey;
      if (undirected) key = ready ? "host.topology.connected" : "host.topology.connecting";
      else if (edge.route === "sfu") key = incoming
        ? ready ? "host.topology.receiving" : "host.topology.pendingFrom"
        : ready ? "host.topology.sending" : "host.topology.pendingTo";
      else key = incoming
        ? ready ? "host.topology.receivingDirect" : "host.topology.pendingDirectFrom"
        : ready ? "host.topology.sendingDirect" : "host.topology.pendingDirectTo";
      const peers = groups.get(key) ?? [];
      peers.push(qualify(label(peer), peer.endpointLabel ?? ""));
      groups.set(key, peers);
    }
    const routes = Array.from(groups, ([key, peers]) => t(key, { peers: list?.format(peers) ?? joinItems(lang, peers) }));
    if (!routes.length && undirected) routes.push(t("host.topology.isolated"));
    return routes.length ? t("host.topology.summary", { subject, routes: clauses(routes) }) : subject;
  });
  const summary = clauses(connections);
  const text = person.endpointLabel
    ? t("host.topology.endpoints", { name: qualify(person.label, role), connections: summary }) : summary;
  return t("host.topology.sentence", { text });
}

function routeEdgeKey(edge: RouteGraphEdge, undirected: boolean): string {
  return undirected
    ? (edge.from < edge.to ? `${edge.from}--${edge.to}` : `${edge.to}--${edge.from}`)
    : `${edge.from}->${edge.to}`;
}

/** How many hands a picture has been through before each end that has it. */
function picturePasses(rootId: string | undefined, edges: readonly RouteGraphEdge[]): ReadonlyMap<string, number> {
  const passes = new Map(rootId === undefined ? [] : [[rootId, 0]]);
  for (const [id, count] of passes) for (const edge of edges)
    if (edge.from === id && edge.selected && edge.ready && !passes.has(edge.to)) passes.set(edge.to, count + 1);
  return passes;
}

/** One clock for every line, so a friend who joins later receives the picture as it leaves the one before them. */
function keepPictureBeat(path: SVGPathElement | null) {
  for (const animation of path?.getAnimations() ?? []) animation.startTime = 0;
}

export const RouteGraph = memo(function RouteGraph({ nodes, rootId, edges, flowing = false, emptyLabel, label }: {
  nodes: readonly RouteGraphNode[];
  rootId: string | null;
  edges: readonly RouteGraphEdge[];
  /** The shared picture is on its way along the connected lines: neither paused nor a graph of room links. */
  flowing?: boolean;
  emptyLabel?: string;
  label?: string;
}) {
  const copy = useCopy();
  const { t, lang } = copy;
  const list = useMemo(() => lang === "zh" || lang === "zh-Hant" ? null : new Intl.ListFormat(lang), [lang]);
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
    const passes = picturePasses(rootId ? owner.get(rootId) : undefined, visible);
    return { byId, people, drawable, visible, width, height, cards, paths, paintOrder, passes };
  }, [nodes, rootId, edges, undirected, containerWidth]);

  const { byId, people, drawable, visible, width, height, cards, paths, paintOrder, passes } = geometry;
  const previousPending = useRef(new Set<string>());
  const [settled, setSettled] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const nextPending = new Set<string>();
    const confirmedKeys = new Set<string>();
    const newlySettled: string[] = [];
    for (const edge of visible) {
      const key = routeEdgeKey(edge, undirected);
      if (edge.selected && edge.ready) {
        confirmedKeys.add(key);
        if (previousPending.current.has(key)) newlySettled.push(key);
      } else {
        nextPending.add(key);
      }
    }
    previousPending.current = nextPending;
    setSettled(current => {
      if (!current.size && !newlySettled.length) return current;
      let changed = false;
      const next = new Set(current);
      for (const key of current) {
        if (!confirmedKeys.has(key)) { next.delete(key); changed = true; }
      }
      for (const key of newlySettled) {
        if (!next.has(key)) { next.add(key); changed = true; }
      }
      return changed ? next : current;
    });
  }, [visible, undirected]);
  const activeEmphasis = emphasis && cards.some(card => card.person.id === emphasis.id) ? emphasis : null;
  const activeId = activeEmphasis?.id ?? null;
  const relatedNodes = useMemo(() => activeId
    ? new Set<string>([activeId, ...visible.flatMap(edge => edge.from === activeId ? [edge.to] : edge.to === activeId ? [edge.from] : [])])
    : null, [activeId, visible]);
  const activeMembers = activeId
    ? people.find(([first]) => first.id === activeId)
    : undefined;
  const description = activeMembers
    ? describeParticipant(activeMembers, drawable, byId, undirected, true, copy, list)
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
      <g>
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
          const key = routeEdgeKey(edge, undirected);
          const isSettled = confirmed && settled.has(key);
          const related = activeId ? edge.from === activeId || edge.to === activeId : undefined;
          return <g key={index} className="c3-route-edge-item" data-related={related ? "true" : undefined}>
            {confirmed && <path d={paths[index]} className="lr-route-bridge" />}
            <path d={paths[index]}
              className={`lr-route-edge is-${edge.route ?? "p2p"}${confirmed ? (isSettled ? " is-settled" : "") : " is-pending"}`}
              markerEnd={undirected ? undefined : `url(#${arrowId})`}
              onAnimationEnd={isSettled ? () => setSettled(current => {
                if (!current.has(key)) return current;
                const next = new Set(current);
                next.delete(key);
                return next;
              }) : undefined} />
            {flowing && confirmed && passes.has(edge.from) && <path ref={keepPictureBeat} d={paths[index]} pathLength={1}
              className={`lr-route-picture is-${edge.route ?? "p2p"}`} style={{ "--passes": passes.get(edge.from) } as CSSProperties} />}
          </g>;
        })}
      </g>
    </svg>}
    {description && <p className="c3-route-description" aria-hidden="true">{description}</p>}
    {!!people.length && <ul className="visually-hidden">
      {people.map(members => <li key={members[0].id}>
        {describeParticipant(members, drawable, byId, undirected, false, copy, list)}
      </li>)}
    </ul>}
  </div>;
});
