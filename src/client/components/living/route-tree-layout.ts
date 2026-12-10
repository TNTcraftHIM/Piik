export const CARD_WIDTH = 122;
export const HEADER_HEIGHT = 38;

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

export interface RoutePoint {
  x: number;
  y: number;
}

export interface RouteLayoutResult {
  points: Map<string, RoutePoint>;
  width: number;
  height: number;
  outline: boolean;
  depths: Map<string, number>;
  parents: Map<string, string>;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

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

/** Single layout owner: computes aligned orthogonal card centers for rooms, layered trees, and narrow vertical outlines. */
export function routeGraphLayout(nodes: readonly RouteGraphNode[], rootId: string | null,
  edges: readonly RouteGraphEdge[], containerWidth: number): RouteLayoutResult {
  const config = topologyLayoutForWidth(containerWidth);
  const points = new Map<string, RoutePoint>();
  const depths = new Map<string, number>();
  const parents = new Map<string, string>();
  if (!nodes.length) return { points, width: config.baseWidth, height: 0, outline: false, depths, parents };

  const hasEdges = edges.length > 0;
  const marginX = hasEdges ? 18 : 14;
  const marginY = hasEdges ? 24 : 14;

  if (rootId === null) {
    const outline = nodes.length > (config.baseWidth < 420 ? 6 : 8);
    const width = outline && Number.isFinite(containerWidth)
      ? Math.max(config.baseWidth, Math.min(1080, Math.round(containerWidth))) : config.baseWidth;
    const minColGap = 28;
    const maxCols = Math.max(1, Math.floor((width - 2 * marginX + minColGap) / (CARD_WIDTH + minColGap)));

    if (outline) {
      const rowGap = hasEdges ? 26 : 16;
      const cols = Math.min(maxCols, Math.max(1, Math.min(Math.floor(nodes.length / 2), Math.ceil(nodes.length / 4))));
      if (cols === 1) {
        const cx = round1(width / 2);
        nodes.forEach((node, index) => points.set(node.id, {
          x: cx,
          y: round1(marginY + HEADER_HEIGHT / 2 + index * (HEADER_HEIGHT + rowGap)),
        }));
      } else if (cols === 2) {
        const colGap = Math.min(124, Math.max(minColGap, Math.floor(width - 2 * marginX - 2 * CARD_WIDTH)));
        const startX = (width - (2 * CARD_WIDTH + colGap)) / 2 + CARD_WIDTH / 2;
        nodes.forEach((node, index) => points.set(node.id, {
          x: round1(startX + (index % 2) * (CARD_WIDTH + colGap)),
          y: round1(marginY + HEADER_HEIGHT / 2 + Math.floor(index / 2) * (HEADER_HEIGHT + rowGap)),
        }));
      } else {
        const colGap = Math.floor((width - 2 * marginX - cols * CARD_WIDTH) / (cols - 1));
        const colX = (col: number) => round1(marginX + CARD_WIDTH / 2 + col * (CARD_WIDTH + colGap));
        const rowY = (row: number) => round1(marginY + HEADER_HEIGHT / 2 + row * (HEADER_HEIGHT + rowGap));
        const sideCount = Math.max(0, nodes.length - 2 * cols);
        const rightSide = Math.ceil(sideCount / 2);
        const leftSide = sideCount - rightSide;
        const bottomRow = rightSide + 1;
        const slots: RoutePoint[] = [
          ...Array.from({ length: cols }, (_, c) => ({ x: colX(c), y: rowY(0) })),
          ...Array.from({ length: rightSide }, (_, r) => ({ x: colX(cols - 1), y: rowY(r + 1) })),
          ...Array.from({ length: cols }, (_, c) => ({ x: colX(cols - 1 - c), y: rowY(bottomRow) })),
          ...Array.from({ length: leftSide }, (_, r) => ({ x: colX(0), y: rowY(leftSide - r) })),
        ];
        nodes.forEach((node, index) => points.set(node.id, slots[index]));
      }
    } else {
      const rowGap = hasEdges ? 42 : 20;
      const n = nodes.length;
      const cols = n <= 1 ? 1
        : n === 2 ? Math.min(2, maxCols)
        : n === 3 ? (maxCols >= 3 ? 3 : Math.min(2, maxCols))
        : n === 4 ? Math.min(2, maxCols)
        : n <= 6 ? (maxCols >= 3 ? 3 : Math.min(2, maxCols))
        : maxCols >= 4 ? 4 : maxCols >= 3 ? 3 : Math.min(2, maxCols);
      const preferredGap = cols === 2 ? 124 : cols === 3 ? 72 : 42;
      const maxAvailGap = cols > 1 ? Math.floor((width - 2 * marginX - cols * CARD_WIDTH) / (cols - 1)) : 0;
      const colGap = Math.max(0, Math.min(preferredGap, maxAvailGap));
      const startX = (width - (cols * CARD_WIDTH + Math.max(0, cols - 1) * colGap)) / 2 + CARD_WIDTH / 2;
      nodes.forEach((node, index) => points.set(node.id, {
        x: round1(startX + (index % cols) * (CARD_WIDTH + colGap)),
        y: round1(marginY + HEADER_HEIGHT / 2 + Math.floor(index / cols) * (HEADER_HEIGHT + rowGap)),
      }));
    }

    const maxBottom = Math.max(0, ...[...points.values()].map(point => point.y + HEADER_HEIGHT / 2));
    return { points, width, height: round1(maxBottom + marginY), outline, depths, parents };
  }

  // Directed media tree: selected edges claim preferred layout parents first; every actual edge is still drawn.
  const ids = new Set(nodes.map(node => node.id));
  for (const edge of [...edges.filter(edge => edge.selected), ...edges.filter(edge => !edge.selected)]) {
    if (edge.to !== rootId && ids.has(edge.from) && ids.has(edge.to) && !parents.has(edge.to)) parents.set(edge.to, edge.from);
  }
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    const parent = parents.get(node.id);
    if (parent) children.set(parent, [...children.get(parent) ?? [], node.id]);
  }
  const order: string[] = [];
  function visit(id: string, depth: number): void {
    if (depths.has(id)) return;
    depths.set(id, depth);
    order.push(id);
    for (const child of children.get(id) ?? []) visit(child, depth + 1);
  }
  if (ids.has(rootId)) visit(rootId, 0);
  const detached: string[] = [];
  for (const node of nodes) {
    if (!depths.has(node.id)) {
      visit(node.id, 1);
      detached.push(node.id);
    }
  }

  const width = config.baseWidth;
  const maxDepth = Math.max(0, ...depths.values());
  const numCols = maxDepth + 1;
  const minColGap = 30;
  const fitsHorizontal = numCols * CARD_WIDTH + Math.max(0, numCols - 1) * minColGap + 2 * marginX <= width;
  const outline = !fitsHorizontal;

  if (fitsHorizontal) {
    const preferredGap = numCols === 2 ? 104 : numCols === 3 ? 72 : 44;
    const maxAvailGap = numCols > 1 ? Math.floor((width - 2 * marginX - numCols * CARD_WIDTH) / (numCols - 1)) : 0;
    const colGap = Math.max(0, Math.min(preferredGap, maxAvailGap));
    const startX = (width - (numCols * CARD_WIDTH + Math.max(0, numCols - 1) * colGap)) / 2 + CARD_WIDTH / 2;
    const rowStep = HEADER_HEIGHT + (hasEdges ? 28 : 18);

    const ys = new Map<string, number>();
    const placed = new Set<string>();
    let leafRow = 0;
    const placeY = (id: string): void => {
      if (placed.has(id)) return;
      placed.add(id);
      const placedChildren: string[] = [];
      for (const child of children.get(id) ?? []) {
        if (placed.has(child)) continue;
        placeY(child);
        placedChildren.push(child);
      }
      const cy = placedChildren.length
        ? (ys.get(placedChildren[0])! + ys.get(placedChildren[placedChildren.length - 1])!) / 2
        : marginY + HEADER_HEIGHT / 2 + (id === rootId && order.length > 1 ? 0 : leafRow++) * rowStep;
      ys.set(id, cy);
    };
    if (ids.has(rootId)) placeY(rootId);
    for (const id of detached) placeY(id);
    if (ids.has(rootId) && detached.length) {
      const roots = [...children.get(rootId) ?? [], ...detached].filter(id => ys.has(id));
      if (roots.length) ys.set(rootId, (Math.min(...roots.map(id => ys.get(id)!)) + Math.max(...roots.map(id => ys.get(id)!))) / 2);
    }

    const byDepth = new Map<number, string[]>();
    for (const id of order) {
      const depth = depths.get(id) ?? 0;
      byDepth.set(depth, [...byDepth.get(depth) ?? [], id]);
    }
    const tops = new Map<string, number>();
    for (const column of byDepth.values()) {
      column.sort((a, b) => (ys.get(a) ?? 0) - (ys.get(b) ?? 0));
      let minTop = marginY;
      for (const id of column) {
        const top = Math.max(minTop, (ys.get(id) ?? marginY + HEADER_HEIGHT / 2) - HEADER_HEIGHT / 2);
        tops.set(id, top);
        minTop = top + rowStep;
      }
    }
    const shift = marginY - Math.min(...tops.values());
    for (const id of order) {
      const depth = depths.get(id) ?? 0;
      const x = nodes.length === 1 ? width / 2 : startX + depth * (CARD_WIDTH + colGap);
      points.set(id, { x: round1(x), y: round1(tops.get(id)! + shift + HEADER_HEIGHT / 2) });
    }
  } else {
    const leftMargin = 16;
    const rightGutter = hasEdges ? 28 : 16;
    const availableIndent = Math.max(0, width - leftMargin - rightGutter - CARD_WIDTH);
    const indent = maxDepth > 0 ? Math.min(34, availableIndent / maxDepth) : 0;
    const usedW = CARD_WIDTH + maxDepth * indent;
    const baseLeft = leftMargin + Math.max(0, width - leftMargin - rightGutter - usedW) / 2;
    const rowStep = HEADER_HEIGHT + (hasEdges ? 24 : 16);
    order.forEach((id, index) => {
      const left = baseLeft + (depths.get(id) ?? 0) * indent;
      points.set(id, {
        x: round1(left + CARD_WIDTH / 2),
        y: round1(marginY + HEADER_HEIGHT / 2 + index * rowStep),
      });
    });
  }

  const maxBottom = Math.max(0, ...[...points.values()].map(point => point.y + HEADER_HEIGHT / 2));
  return { points, width, height: round1(maxBottom + marginY), outline, depths, parents };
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
