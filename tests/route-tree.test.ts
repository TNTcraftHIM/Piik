import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { RouteGraph } from "../src/client/components/living/RouteGraph.tsx";
import { participantColor } from "../src/client/components/living/participant-color.ts";
import { routeGraphLayout, topologyLayoutForWidth, type RouteGraphNode, type RouteGraphEdge } from "../src/client/components/living/route-tree-layout.ts";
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

/** Every card's box and points along every line, read from the drawing itself. */
function drawing(html: string) {
  const cards = Array.from(html.matchAll(/<rect class="c3-route-card" x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g),
    ([, x, y, width, height]) => ({ left: +x, top: +y, right: +x + +width, bottom: +y + +height }));
  const lines = Array.from(html.matchAll(/<path d="(M [^"]+)" class="lr-route-edge/g), ([, path]) => {
    const values = path.match(/-?[\d.]+/g)!.map(Number);
    const points: { x: number; y: number }[] = [];
    for (let index = 2; index + 5 < values.length; index += 6) {
      const [x0, y0, x1, y1, x2, y2, x3, y3] = values.slice(index - 2, index + 6);
      for (let t = .05; t < 1; t += .05) {
        const a = (1 - t) ** 3, b = 3 * (1 - t) ** 2 * t, c = 3 * (1 - t) * t ** 2, d = t ** 3;
        points.push({ x: a * x0 + b * x1 + c * x2 + d * x3, y: a * y0 + b * y1 + c * y2 + d * y3 });
      }
    }
    return points;
  });
  return { cards, lines };
}

describe("RouteGraph", () => {
  it("draws no line across a person's card, whichever endpoints it joins", () => {
    const endpoints = (person: string) => [
      { id: `${person}-app`, label: person, identity: person, kind: "person" as const, endpointKind: "app" as const, endpointLabel: "App" },
      { id: `${person}-page`, label: person, identity: person, kind: "person" as const, endpointKind: "webpage" as const, endpointLabel: "Webpage" }];
    const local = (person: string) => ({ from: `${person}-app`, to: `${person}-page`, selected: true, ready: true, presentation: true });
    const cases: [RouteGraphNode[], RouteGraphEdge[]][] = [
      // A person without endpoints sends to an App, which sends on from under its own card.
      [[{ id: "host", label: "Host" }, ...endpoints("nori"), { id: "kiki", label: "Kiki" }],
        [{ from: "host", to: "nori-app", selected: true, ready: true }, local("nori"),
          { from: "nori-app", to: "kiki", selected: false, ready: false }]],
      // Two people with two endpoints each.
      [[{ id: "host", label: "Host" }, ...endpoints("nori"), ...endpoints("kiki")],
        [{ from: "host", to: "nori-app", selected: true, ready: true }, local("nori"),
          { from: "nori-app", to: "kiki-app", selected: true, ready: true }, local("kiki")]],
      // The second endpoint of a card is reached past the first.
      [[{ id: "host", label: "Host" }, ...endpoints("nori"), { id: "kiki", label: "Kiki" }],
        [{ from: "host", to: "nori-page", selected: true, ready: true }, { from: "nori-page", to: "kiki", selected: true, ready: true }]],
    ];
    for (const [nodes, edges] of cases) {
      const { cards, lines } = drawing(renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "host", edges })));
      expect(lines).toHaveLength(edges.length);
      for (const point of lines.flat()) {
        expect(cards.filter(card => point.x > card.left + 1 && point.x < card.right - 1
          && point.y > card.top + 1 && point.y < card.bottom - 1)).toEqual([]);
      }
    }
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
