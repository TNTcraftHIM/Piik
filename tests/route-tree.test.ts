import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { RouteGraph } from "../src/client/components/living/RouteGraph.tsx";
import { participantColor } from "../src/client/components/living/participant-color.ts";
import { routeGraphLayout, topologyLayoutForWidth, type RouteGraphNode, type RouteGraphEdge } from "../src/client/components/living/route-tree-layout.ts";
import { routeGraphDrawing } from "../src/client/components/living/route-graph-drawing.ts";
import { setCopy } from "../src/client/ui/copy.ts";

afterEach(() => setCopy({ lang: "zh" }));

function accessibleRoutes(html: string): string[] {
  const list = html.split('<ul class="visually-hidden">')[1].split("</ul>")[0];
  return Array.from(list.matchAll(/<li>(.*?)<\/li>/gs), ([, item]) => item.replace(/<[^>]+>/g, ""));
}

describe("topology labels and layout", () => {
  it("uses real-size narrow coordinates without compressing deep trees", () => {
    const narrow = topologyLayoutForWidth(260);
    const desktop = topologyLayoutForWidth(640);

    expect(narrow).toEqual({
      baseWidth: 260,
      hostX: 65,
      columnGap: 130,
      rightLabelReserve: 65,
    });
    expect(
      narrow.hostX + narrow.columnGap + narrow.rightLabelReserve,
    ).toBeLessThanOrEqual(narrow.baseWidth);
    expect(
      narrow.hostX + narrow.columnGap * 3 + narrow.rightLabelReserve,
    ).toBeGreaterThan(narrow.baseWidth);
    expect(desktop.baseWidth).toBe(640);
    expect(desktop.hostX).toBe(210);
    expect(desktop.columnGap).toBe(220);
    expect(desktop.rightLabelReserve).toBe(210);
  });

  it("derives symmetric topology insets at every responsive width", () => {
    for (const width of [260, 390, 520, 640]) {
      const layout = topologyLayoutForWidth(width);
      expect(layout.hostX).toBe(layout.rightLabelReserve);
      expect(
        layout.hostX * 2 + layout.columnGap,
      ).toBe(layout.baseWidth);
    }
  });

  it("keeps topology geometry continuous across the former viewport breakpoint", () => {
    const atBreakpoint = topologyLayoutForWidth(640);
    const afterBreakpoint = topologyLayoutForWidth(641);

    expect(afterBreakpoint).toEqual(atBreakpoint);
    expect(topologyLayoutForWidth(390).baseWidth).toBe(390);
  });
});

/** How many of a drawing's lines pass through the inside of a card, each stretch walked a pixel at a time. */
function linesThroughCards(drawing: ReturnType<typeof routeGraphDrawing>): number {
  return drawing.lines.filter(points => points.slice(1).some((to, index) => {
    const from = points[index];
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y)));
    return Array.from({ length: steps + 1 }, (_, step) => ({
      x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps,
    })).some(point => drawing.cards.some(({ box }) => point.x > box.left + .5 && point.x < box.right - .5
      && point.y > box.top + .5 && point.y < box.bottom - .5));
  })).length;
}

const endpoint = (person: string, kind: "app" | "webpage" | undefined, number?: string): RouteGraphNode => ({
  id: `${person}-${kind ?? "link"}${number ?? ""}`, label: person, identity: person, kind: "person", endpointKind: kind,
  endpointLabel: kind === "app" ? "App" : kind === "webpage" ? "Webpage" : `Connection ${number}`, endpointNumber: number,
});
const joined = (from: string, to: string, more: Partial<RouteGraphEdge> = {}): RouteGraphEdge => ({ from, to, selected: true, ready: true, ...more });

describe("RouteGraph", () => {
  it.each([260, 390, 640, 1500])("draws no line through any card at %i wide, whatever it joins", width => {
    const person = (id: string): RouteGraphNode => ({ id, label: id });
    const rooms: [string, RouteGraphNode[], string | null, RouteGraphEdge[]][] = [
      // Six people and eight endpoints, every one connected to the next two: lines in every direction.
      ["a room's connections", (() => [person("ada"), endpoint("bo", "app"), endpoint("bo", "webpage"), person("cy"), person("dee"),
        endpoint("eli", "app"), endpoint("eli", "webpage"), person("fay")])(), null, []],
      // Two rows of endpoints in one card, beside neighbours that have one row and none.
      ["a person with four endpoints", [person("host"), endpoint("nori", "app"), endpoint("nori", "webpage"),
        endpoint("nori", undefined, "1"), endpoint("nori", undefined, "2"), endpoint("kiki", "webpage"), person("rin")], null, []],
      // A picture's tree with a local display and a candidate that is not selected.
      ["a picture's paths", [person("host"), endpoint("nori", "app"), endpoint("nori", "webpage"), endpoint("kiki", "app"),
        endpoint("kiki", "webpage"), person("rin"), person("sol")], "host", [
        joined("host", "nori-app"), joined("nori-app", "nori-webpage", { presentation: true }),
        joined("nori-app", "kiki-app"), joined("kiki-app", "kiki-webpage", { presentation: true }),
        joined("kiki-app", "rin"), joined("host", "sol"), joined("host", "rin", { selected: false, ready: false }),
        joined("sol", "nori-webpage", { selected: false, ready: false })]],
    ];
    for (const [name, nodes, root, given] of rooms) {
      const edges = given.length ? given : nodes.flatMap((node, index) => [1, 2].map(step =>
        joined(node.id, nodes[(index + step) % nodes.length].id, { ready: step === 1 })));
      const drawing = routeGraphDrawing(nodes, root, edges, width);
      expect(drawing.lines, name).toHaveLength(edges.length);
      expect(linesThroughCards(drawing), `${name}: lines through a card`).toBe(0);
      // Every line ends on the edge of the card it joins, not inside it and not short of it.
      for (const [index, points] of drawing.lines.entries()) {
        for (const [end, id] of [[points[0], edges[index].from], [points[points.length - 1], edges[index].to]] as const) {
          const { box } = drawing.ports.get(id)!.card;
          const onEdge = Math.min(Math.abs(end.x - box.left), Math.abs(end.x - box.right), Math.abs(end.y - box.top), Math.abs(end.y - box.bottom));
          expect(onEdge, `${name}: ${edges[index].from} to ${edges[index].to}`).toBeLessThan(.01);
        }
      }
      expect(Math.max(...drawing.lines.flat().map(point => point.x))).toBeLessThanOrEqual(drawing.width);
      expect(Math.min(...drawing.lines.flat().flatMap(point => [point.x, point.y]))).toBeGreaterThanOrEqual(0);
      expect(Math.max(...drawing.lines.flat().map(point => point.y))).toBeLessThanOrEqual(drawing.height);
    }
  });

  it("draws no line through any card in rooms of every size, and prepares nothing for a room without lines", () => {
    const person = (id: string): RouteGraphNode => ({ id, label: id });
    for (const width of [260, 390, 640, 1500]) {
      for (const count of [2, 5, 13, 34]) {
        for (const shape of [0, 1, 2]) {
          const nodes = Array.from({ length: count }, (_, index) => `p${index}`).flatMap((name, index) => shape === 0 ? [person(name)]
            : shape === 1 || index % 3 === 2 ? [endpoint(name, "app"), endpoint(name, "webpage")]
              : index % 3 ? [endpoint(name, "app")] : [person(name)]);
          for (const steps of [[1, 2], [1, 3, 7]]) {
            const edges = nodes.flatMap((node, index) => steps.map(step => joined(node.id, nodes[(index + step) % nodes.length].id)))
              .filter(edge => edge.from !== edge.to);
            const drawing = routeGraphDrawing(nodes, null, edges, width);
            expect(linesThroughCards(drawing), `${width} wide, ${count} people, shape ${shape}, steps ${steps}`).toBe(0);
          }
        }
      }
    }
    // A hundred and twenty-eight people and no line: the cards are placed and no line's work is done.
    const crowd = routeGraphDrawing(Array.from({ length: 128 }, (_, index) => person(`p${index}`)), null, [], 390);
    expect([crowd.cards.length, crowd.lines.length]).toEqual([128, 0]);
  });

  it("lays out the selected parent while retaining both real candidate edges", () => {
    const nodes = [
      { id: "source", label: "Source" }, { id: "relay", label: "Relay" },
      { id: "viewer", label: "Viewer" }, { id: "helper", label: "Viewer App" },
    ];
    const edges = [
      { from: "helper", to: "viewer", selected: false, ready: true, presentation: true },
      { from: "source", to: "helper", selected: false, ready: false },
      { from: "source", to: "relay", selected: true, ready: true },
      { from: "relay", to: "viewer", selected: true, ready: true },
    ];
    const layout = routeGraphLayout(nodes, "source", edges, 640);
    expect(layout.points.get("viewer")!.x).toBeGreaterThan(layout.points.get("relay")!.x);
    expect(layout.points.get("helper")!.x).toBe(layout.points.get("relay")!.x);
    const html = renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "source", edges }));
    expect(html.match(/class="lr-route-edge /g)).toHaveLength(4);
    expect(html).toContain('class="lr-route-edge is-p2p is-pending is-presentation"');
    expect(html.match(/class="lr-route-edge is-p2p"/g)).toHaveLength(2);
    const viewerRoutes = accessibleRoutes(html).find(item => item.startsWith("Viewer ←"));
    expect(viewerRoutes).toContain("← Relay ·");
    expect(viewerRoutes).toContain("← Viewer App ·");
    expect(html).not.toContain("SFU");
  });

  it("keeps distinct connection labels under one participant identity and color", () => {
    const nodes = [{ id: "source", label: "Source", host: true },
      { id: "app", label: "Friend", identity: "friend-user", kind: "person" as const, endpointKind: "app" as const, endpointLabel: "App" },
      { id: "page", label: "Friend", identity: "friend-user", kind: "person" as const, endpointKind: "webpage" as const, endpointLabel: "Webpage", you: true }];
    const edges = [{ from: "source", to: "app", selected: true, ready: true },
      { from: "app", to: "page", selected: true, ready: true, presentation: true }];
    const html = renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "source", edges }));
    expect(html.match(/class="c3-route-card"/g)).toHaveLength(2);
    expect(html.split(participantColor("friend-user"))).toHaveLength(2);
    expect(html.match(/class="c3-route-endpoint"/g)).toHaveLength(2);
    expect(html).toContain('title="Webpage" data-you="true"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('class="lr-route-edge is-p2p is-presentation"');
  });

  it("keeps a deep graph and its pending alternative inside the narrow outline", () => {
    const nodes: RouteGraphNode[] = Array.from({ length: 21 }, (_, index) => ({ id: `${index}`, label: `Person ${index}` }));
    const edges: RouteGraphEdge[] = nodes.slice(1).map((node, index) => ({ from: `${index}`, to: node.id, selected: true, ready: true }));
    nodes.push({ id: "helper", label: "New App" });
    edges.push({ from: "0", to: "helper", selected: false, ready: false },
      { from: "helper", to: "20", selected: false, ready: false, presentation: true });
    const layout = routeGraphLayout(nodes, "0", edges, 260);
    expect(layout.outline).toBe(true);
    expect(layout.width).toBe(260);
    expect(new Set([...layout.points.values()].map(point => point.y)).size).toBe(nodes.length);
    expect([...layout.points.values()].every(point => point.x >= 0 && point.x + 40 < layout.width)).toBe(true);
    const html = renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "0", edges }));
    expect(html.match(/class="lr-route-edge /g)).toHaveLength(edges.length);
    expect(html).not.toMatch(/NaN|undefined/);
  });

  it("keeps the forwarding service's actual edges and their readiness without widening the panel", () => {
    const nodes = [{ id: "host", label: "Host", host: true }, { id: "sfu", label: "SFU", kind: "sfu" as const },
      { id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }];
    const edges: RouteGraphEdge[] = [{ from: "host", to: "sfu", selected: true, ready: true, route: "sfu" },
      ...["a", "b", "c"].map(to => ({ from: "sfu", to, selected: true, ready: false, route: "sfu" as const }))];
    const render = () => renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "host", edges }));
    const pending = render();
    expect(pending.match(/class="lr-route-edge is-sfu"/g)).toHaveLength(1);
    expect(pending.match(/class="lr-route-edge is-sfu is-pending"/g)).toHaveLength(3);
    edges[1].ready = edges[2].ready = true;
    const html = render();
    expect(html).toContain('viewBox="0 0 640 ');
    expect(html.match(/data-service="true"/g)).toHaveLength(1);
    expect(html.match(/class="lr-route-edge is-sfu"/g)).toHaveLength(3);
    expect(html.match(/class="lr-route-edge is-sfu is-pending"/g)).toHaveLength(1);
  });
});
