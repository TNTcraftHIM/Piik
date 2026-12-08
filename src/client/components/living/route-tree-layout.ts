export interface TopologyLayout {
  baseWidth: number;
  hostX: number;
  columnGap: number;
  rightLabelReserve: number;
}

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

interface RoutePoint {
  x: number;
  y: number;
}

export function routeGraphLayout(nodes: readonly RouteGraphNode[], rootId: string | null,
  edges: readonly RouteGraphEdge[], containerWidth: number) {
  const config = topologyLayoutForWidth(containerWidth);
  if (rootId === null) {
    const outline = nodes.length > (config.baseWidth < 420 ? 6 : 8);
    const width = outline && Number.isFinite(containerWidth)
      ? Math.max(config.baseWidth, Math.min(1080, Math.round(containerWidth))) : config.baseWidth;
    const spacing = outline ? 56 : 60;
    const fittedGap = Math.min(136, width / 3);
    const order = nodes.map(node => node.id);
    if (outline) {
      const left = Math.min(132, width / 2 - 44, width * .36);
      const right = width - left;
      const columns = Math.min(Math.floor(nodes.length / 4), Math.floor((right - left) / 96));
      const sideCount = nodes.length - 2 * columns;
      const rows = Math.ceil(sideCount / 2);
      const top = columns ? 58 : 34;
      const bottom = top + (rows - 1 + (columns ? 2 : 0)) * spacing;
      const topSideRow = top + (columns ? spacing : 0);
      const columnX = (index: number) => left + (index + .5) * (right - left) / columns;
      const rim: RoutePoint[] = [
        ...Array.from({ length: columns }, (_, i) => ({ x: columnX(i), y: top })),
        ...Array.from({ length: rows }, (_, i) => ({ x: right, y: topSideRow + i * spacing })),
        ...Array.from({ length: columns }, (_, i) => ({ x: columnX(columns - 1 - i), y: bottom })),
        ...Array.from({ length: sideCount - rows }, (_, i) => ({ x: left, y: topSideRow + (sideCount - rows - 1 - i) * spacing })),
      ];
      const points = new Map(order.map((id, index) => [id, rim[index]]));
      return { points, width, outline };
    }
    const height = nodes.length <= 2 ? 124 : 196;
    const points = new Map<string, RoutePoint>(order.map((id, index) => {
      const angle = (index + .5) * 2 * Math.PI / nodes.length;
      return [id, {
        x: width / 2 + (nodes.length < 2 ? 0 : Math.sin(angle) * (width - fittedGap) / 2),
        y: height / 2 - 4 - (nodes.length < 3 ? 0 : Math.cos(angle) * (height / 2 - 51)),
      }];
    }));
    return { points, width, outline };
  }
  const ids = new Set(nodes.map(node => node.id));
  const parents = new Map<string, string>();
  // Only the layout chooses a preferred parent. Every actual edge is rendered.
  for (const edge of [...edges.filter(edge => edge.selected), ...edges.filter(edge => !edge.selected)]) {
    if (edge.to !== rootId && ids.has(edge.from) && ids.has(edge.to) && !parents.has(edge.to)) parents.set(edge.to, edge.from);
  }
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    const parent = parents.get(node.id);
    if (parent) children.set(parent, [...children.get(parent) ?? [], node.id]);
  }
  const spacing = nodes.length > 11 ? 58 : 60;
  const points = new Map<string, RoutePoint>();
  const depths = new Map<string, number>();
  const order: string[] = [];
  let row = 0;
  function place(id: string, depth: number): void {
    if (depths.has(id)) return;
    depths.set(id, depth);
    order.push(id);
    const placedChildren: string[] = [];
    for (const child of children.get(id) ?? []) {
      if (depths.has(child)) continue;
      place(child, depth + 1);
      placedChildren.push(child);
    }
    const y = placedChildren.length
      ? placedChildren.reduce((sum, child) => sum + points.get(child)!.y, 0) / placedChildren.length
      : 40 + (id === rootId ? 0 : row++) * spacing;
    points.set(id, { x: config.hostX + depth * config.columnGap, y });
  }
  if (ids.has(rootId)) place(rootId, 0);
  const detached: string[] = [];
  for (const node of nodes) if (!depths.has(node.id)) {
    place(node.id, 1);
    detached.push(node.id);
  }
  const root = points.get(rootId);
  if (root && detached.length) {
    const roots = [...children.get(rootId) ?? [], ...detached];
    root.y = roots.reduce((sum, id) => sum + points.get(id)!.y, 0) / roots.length;
  }
  const height = Math.max(140, row * spacing + 64);
  if (root && nodes.length === 1) { root.x = config.baseWidth / 2; root.y = height / 2; }
  let width = Math.max(config.baseWidth, ...[...points.values()].map(point => point.x + config.rightLabelReserve));
  const allY = [...points.values()].map(point => point.y);
  const minY = Math.min(...allY) - 26, maxY = Math.max(...allY) + 34;
  const shift = Math.max(0, (height - (maxY - minY)) / 2 - minY + 4);
  for (const point of points.values()) point.y += shift;
  const maxDepth = Math.max(1, ...depths.values());
  if (width > config.baseWidth && (config.baseWidth - 120) / maxDepth >= 104) {
    const fittedGap = (config.baseWidth - 120) / maxDepth;
    for (const [id, point] of points) point.x = 60 + depths.get(id)! * fittedGap;
    width = config.baseWidth;
  }
  const outline = width > config.baseWidth;
  if (outline) {
    const indent = Math.min(36, (config.baseWidth - 196) / maxDepth);
    order.forEach((id, index) => points.set(id, { x: 40 + depths.get(id)! * indent, y: 36 + index * spacing }));
    width = config.baseWidth;
  }
  return { points, width, outline };
}

const MIN_LAYOUT_WIDTH = 260;
const MAX_LAYOUT_WIDTH = 640;

function interpolate(start: number, end: number, progress: number): number {
  return Math.round(start + (end - start) * progress);
}

export function topologyLayoutForWidth(containerWidth: number): TopologyLayout {
  const finiteWidth = Number.isFinite(containerWidth)
    ? containerWidth
    : MAX_LAYOUT_WIDTH;
  const baseWidth = Math.round(
    Math.min(MAX_LAYOUT_WIDTH, Math.max(MIN_LAYOUT_WIDTH, finiteWidth)),
  );
  const progress =
    (baseWidth - MIN_LAYOUT_WIDTH) /
    (MAX_LAYOUT_WIDTH - MIN_LAYOUT_WIDTH);
  const columnGap = interpolate(130, 220, progress);
  const hostX = (baseWidth - columnGap) / 2;
  return {
    baseWidth,
    hostX,
    columnGap,
    rightLabelReserve: hostX,
  };
}
