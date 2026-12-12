export interface RouteGraphNode {
  id: string;
  label: string;
  identity?: string;
  avatar?: string;
  you?: boolean;
  /** The room's creator: a fact of the person, the same on each of their connections. */
  owner?: boolean;
  kind?: "person" | "endpoint" | "sfu";
  endpointLabel?: string;
}

export interface RouteGraphEdge {
  from: string;
  to: string;
  selected: boolean;
  ready: boolean;
  route?: "p2p" | "sfu";
}

export interface RoutePoint {
  labelSide: "top" | "bottom" | "left" | "right";
  labelWidth: number;
  x: number;
  y: number;
}

/** One line between two ends. A selected route wins; several selected routes are ready together, a room link when any is. */
export function mergeRouteEdges(edges: readonly RouteGraphEdge[], undirected: boolean,
  end: (id: string) => string | undefined): RouteGraphEdge[] {
  const links = new Map<string, RouteGraphEdge>();
  for (const edge of edges) {
    const from = end(edge.from), to = end(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = JSON.stringify(undirected && from > to ? [to, from] : [from, to]);
    const previous = links.get(key);
    if (!previous || edge.selected && !previous.selected) {
      links.set(key, { ...edge, from, to });
    } else if (edge.selected && previous.selected) {
      previous.ready = undirected ? previous.ready || edge.ready : previous.ready && edge.ready;
    }
  }
  return [...links.values()];
}


export const RADIUS = 22;
export const LABEL_HEIGHT = 20;

export function routeGraphLayout(nodes: readonly RouteGraphNode[], rootId: string | null,
  edges: readonly RouteGraphEdge[], containerWidth: number) {
  const width = Math.round(Math.max(260, Math.min(640, Number.isFinite(containerWidth) ? containerWidth : 640)));
  const points = new Map<string, RoutePoint>();
  const count = nodes.length;
  if (count <= 1) {
    if (count) points.set(nodes[0].id, { x: width / 2, y: 30, labelSide: "bottom", labelWidth: width - 16 });
    return { width, height: count ? 80 : 0, points, outline: false };
  }

  if (rootId === null) {
    // Walk clockwise. Reserve the interior for links, even when a tall room outgrows a circle.
    const top = count >= 3, bottom = count >= 4;
    const sides = count - (top ? 1 : 0) - (bottom ? 1 : 0);
    const rows = Math.ceil(sides / 2);
    const step = Math.min(94, width / 4, 64 + 96 / rows);
    const height = Math.round((rows - 1) * step + (top ? 110 : 36) + (bottom ? 110 : 36));
    const mid = width / 2;
    const radius = Math.min(165, mid - Math.min(112, 28 + width * .19));
    const end = (index: number, above: boolean) => points.set(nodes[index].id, {
      x: mid, y: above ? 48 : height - 48, labelSide: above ? "top" : "bottom", labelWidth: width - 16,
    });
    if (top) end(0, true);
    if (bottom) end(rows + 1, false);
    for (let index = 0; index < sides; index++) {
      const right = index < rows;
      const size = right ? rows : sides - rows;
      const row = right ? index : sides - index - 1;
      const phase = (row + 1) / (size + 1);
      const offset = radius * (.62 + .38 * Math.sin(Math.PI * phase));
      const y = (top ? 110 : 36) + (rows - 1) * step * (size === 1 ? .5 : row / (size - 1));
      const node = nodes[index + (top ? 1 : 0) + (!right && bottom ? 1 : 0)];
      points.set(node.id, {
        x: mid + (right ? offset : -offset), y, labelSide: right ? "right" : "left",
        labelWidth: Math.min(124, mid - offset - RADIUS - 5),
      });
    }
    return { width, height, points, outline: false };
  }

  // Directed media tree: selected edges claim preferred layout parents first; every actual edge is still drawn.
  const parents = new Map<string, string>();
  const ids = new Set(nodes.map(node => node.id));
  for (const edge of [...edges.filter(edge => edge.selected), ...edges.filter(edge => !edge.selected)]) {
    if (edge.to !== rootId && ids.has(edge.from) && ids.has(edge.to) && !parents.has(edge.to)) parents.set(edge.to, edge.from);
  }
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    const parent = parents.get(node.id);
    if (parent) children.set(parent, [...children.get(parent) ?? [], node.id]);
  }
  const depths = new Map<string, number>();
  const order: string[] = [];
  const rows = new Map<string, number>();
  let nextRow = 0;
  function place(id: string, depth: number) {
    depths.set(id, depth);
    order.push(id);
    const childRows = [];
    for (const child of children.get(id) ?? []) {
      if (depths.has(child)) continue;
      place(child, depth + 1);
      childRows.push(rows.get(child)!);
    }
    rows.set(id, childRows.length ? (childRows[0] + childRows[childRows.length - 1]) / 2 : nextRow++);
  }
  if (ids.has(rootId)) place(rootId, 0);
  for (const node of nodes) if (!depths.has(node.id)) place(node.id, 1);

  const depth = Math.max(...depths.values());
  const gap = Math.min(196, (width - 88) / Math.max(1, depth));
  const outline = gap < 84;
  if (outline) {
    const indent = Math.min(24, (width - 160) / depth);
    order.forEach((id, index) => points.set(id, {
      x: (width - indent * depth) / 2 - 40 + indent * depths.get(id)!,
      y: 36 + index * 76, labelSide: "right", labelWidth: 92,
    }));
    return { width, height: 72 + (count - 1) * 76, points, outline };
  }
  for (const [id, row] of rows) {
    points.set(id, {
      x: width / 2 + (depths.get(id)! - depth / 2) * gap,
      y: 54 + row * 84, labelSide: row < (nextRow - 1) / 2 ? "top" : "bottom",
      labelWidth: Math.min(116, gap - 12, width - depth * gap - 8),
    });
  }
  return { width, height: 108 + (nextRow - 1) * 84, points, outline };
}
