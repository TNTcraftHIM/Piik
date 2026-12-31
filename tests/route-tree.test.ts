import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RouteGraph } from "../src/client/components/living/RouteGraph.tsx";
import { participantColor } from "../src/client/components/living/participant-color.ts";
import { routeGraphLayout, type RouteGraphNode, type RouteGraphEdge } from "../src/client/components/living/route-tree-layout.ts";
import * as routeDrawing from "../src/client/components/living/route-graph-drawing.ts";
import { routeGraphDrawing } from "../src/client/components/living/route-graph-drawing.ts";
import { setCopy } from "../src/client/ui/copy.ts";
import { mountReactDOM } from "./fixtures/react-dom.ts";

afterEach(() => setCopy({ lang: "zh" }));

function accessibleRoutes(html: string): string[] {
  const list = html.split('<ul class="visually-hidden">')[1].split("</ul>")[0];
  return Array.from(list.matchAll(/<li>(.*?)<\/li>/gs), ([, item]) => item.replace(/<[^>]+>/g, ""));
}

/** How many of a drawing's lines pass through the inside of a card, each stretch walked a pixel at a time. */
function linesThroughCards(drawing: ReturnType<typeof routeGraphDrawing>): number {
  const areas = drawing.cards.flatMap(({ box, label }) => [box, label]);
  return drawing.lines.filter(points => points.slice(1).some((to, index) => {
    const from = points[index];
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y)));
    return Array.from({ length: steps + 1 }, (_, step) => ({
      x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps,
    })).some(point => areas.some(box => point.x > box.left + .5 && point.x < box.right - .5
      && point.y > box.top + .5 && point.y < box.bottom - .5));
  })).length;
}

const assertDisjoint = (label: string, drawing: ReturnType<typeof routeGraphDrawing>) => {
  const areas = drawing.cards.flatMap(({ box, label }) => [box, label]);
  for (const [i, a] of areas.entries()) {
    expect(a.left >= 0 && a.right <= drawing.width && a.top >= 0 && a.bottom <= drawing.height, label).toBe(true);
    const overlaps = areas.slice(i + 1).some(b => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);
    expect(overlaps, label + ": overlapping names or people").toBe(false);
  }
  for (const [edgeIndex, points] of drawing.lines.entries()) {
    expect(points.length, `${label}: edge ${edgeIndex} points`).toBeGreaterThanOrEqual(2);
  }
  expect(linesThroughCards(drawing), `${label}: lines through cards`).toBe(0);
};

const endpoint = (person: string, number: number): RouteGraphNode => ({
  id: `${person}-${number}`, label: person, identity: person, kind: "person", endpointLabel: `Connection ${number}`,
});
const joined = (from: string, to: string, more: Partial<RouteGraphEdge> = {}): RouteGraphEdge => ({ from, to, selected: true, ready: true, ...more });

describe("RouteGraph", () => {
  it.each([260, 390, 640, 1500])("draws no line through any card at %i wide, whatever it joins", width => {
    const person = (id: string): RouteGraphNode => ({ id, label: id });
    const rooms: [string, RouteGraphNode[], string | null, RouteGraphEdge[]][] = [
      ["a room's connections", ["ada", "bo", "cy", "dee", "eli", "fay"].map(person), null, []],
      ["a picture's paths", ["host", "nori", "kiki", "rin", "sol"].map(person), "host", [
        joined("host", "nori"), joined("nori", "kiki"), joined("kiki", "rin"), joined("host", "sol"),
        joined("rin", "host"), joined("host", "rin", { selected: false, ready: false }),
        joined("sol", "nori", { selected: false, ready: false })]],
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
          const { box } = drawing.cards.find(card => card.person.id === id)!;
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
        const nodes = Array.from({ length: count }, (_, index) => person(`p${index}`));
        for (const steps of [[1, 2], [1, 3, 7]]) {
          const edges = nodes.flatMap((node, index) => steps.map(step => joined(node.id, nodes[(index + step) % nodes.length].id)))
            .filter(edge => edge.from !== edge.to);
          const drawing = routeGraphDrawing(nodes, null, edges, width);
          const label = `${width} wide, ${count} people, steps ${steps}`;
          expect(drawing.lines, label).toHaveLength(edges.length);
          assertDisjoint(label, drawing);
        }
      }
    }
    // A hundred and twenty-eight people and no line: the cards are placed and no line's work is done.
    const crowd = routeGraphDrawing(Array.from({ length: 128 }, (_, index) => person(`p${index}`)), null, [], 390);
    expect([crowd.cards.length, crowd.lines.length]).toEqual([128, 0]);
  });

  it("lays out the selected parent while retaining both real candidate edges", () => {
    setCopy({ lang: "zh" });
    const nodes = [
      { id: "source", label: "Source" }, { id: "relay", label: "Relay" },
      { id: "viewer", label: "Viewer" }, { id: "helper", label: "Other relay" },
    ];
    const edges = [
      { from: "helper", to: "viewer", selected: false, ready: true },
      { from: "source", to: "helper", selected: false, ready: false },
      { from: "source", to: "relay", selected: true, ready: true },
      { from: "relay", to: "viewer", selected: true, ready: true },
    ];
    const layout = routeGraphLayout(nodes, "source", edges, 640);
    expect(layout.points.get("viewer")!.x).toBeGreaterThan(layout.points.get("relay")!.x);
    expect(layout.points.get("helper")!.x).toBe(layout.points.get("relay")!.x);
    const html = renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "source", edges }));
    expect(html.match(/class="lr-route-edge /g)).toHaveLength(4);
    expect(html.match(/class="lr-route-edge is-p2p is-pending"/g)).toHaveLength(2);
    expect(html.match(/class="lr-route-edge is-p2p"/g)).toHaveLength(2);
    expect(accessibleRoutes(html)).toContain("Viewer 正在直连 Other relay 以接收画面；直接从 Relay 接收画面。");
    expect(html).not.toContain("SFU");
  });

  it("sends the playing picture hop by hop along connected lines only", () => {
    const nodes = ["source", "helper", "viewer", "waiting", "last"].map(id => ({ id, label: id }));
    const edges = [joined("source", "helper"), joined("helper", "viewer"), joined("source", "waiting", { ready: false }), joined("waiting", "last")];
    const picture = (flowing: boolean) => [...renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "source", edges, flowing }))
      .matchAll(/lr-route-picture[^>]*--passes:(\d)/g)].map(match => match[1]);
    expect(picture(true)).toEqual(["0", "1"]);
    expect(picture(false)).toEqual([]);
  });

  it("keeps distinct connection labels under one participant identity and color", () => {
    const nodes = [{ id: "source", label: "Source", owner: true },
      { id: "desk", label: "Friend", identity: "friend-user", kind: "person" as const, endpointLabel: "Connection 1" },
      { id: "phone", label: "Friend", identity: "friend-user", kind: "person" as const, endpointLabel: "Connection 2", you: true }];
    const edges = [{ from: "source", to: "desk", selected: true, ready: true },
      { from: "desk", to: "phone", selected: true, ready: true }];
    const html = renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "source", edges }));
    expect(html.match(/class="c3-route-card"/g)).toHaveLength(2);
    expect(html.split(participantColor("friend-user"))).toHaveLength(2);
    expect(html.match(/class="lr-route-edge /g)).toHaveLength(1);
    expect(html).toContain("Connection 2");
    expect(html).toContain('tabindex="0"');
  });

  it("keeps opposite directions and requires each selected picture hop in one direction to be ready", () => {
    const nodes = [endpoint("ada", 1), endpoint("ada", 2), endpoint("bo", 1)];
    const edges = [
      joined("ada-1", "bo-1"),
      joined("ada-2", "bo-1", { ready: false }),
      joined("bo-1", "ada-1"),
    ];
    const [outbound, inbound] = routeGraphDrawing([nodes[0], nodes[2]], "ada-1", [edges[0], edges[2]], 640).lines;
    expect(outbound[0]).not.toEqual(inbound.at(-1));
    expect(outbound.at(-1)).not.toEqual(inbound[0]);
    for (const ordered of [edges, [...edges].reverse()]) {
      const html = renderToStaticMarkup(createElement(RouteGraph, { nodes, rootId: "ada-1", edges: ordered }));
      expect(html.match(/class="lr-route-edge /g)).toHaveLength(2);
      expect(html.match(/class="lr-route-edge is-p2p is-pending"/g)).toHaveLength(1);
    }
  });
  it("keeps a deep graph and its pending alternative inside the narrow outline", () => {
    const nodes: RouteGraphNode[] = Array.from({ length: 21 }, (_, index) => ({ id: `${index}`, label: `Person ${index}` }));
    const edges: RouteGraphEdge[] = nodes.slice(1).map((node, index) => ({ from: `${index}`, to: node.id, selected: true, ready: true }));
    nodes.push({ id: "helper", label: "New App" });
    edges.push({ from: "0", to: "helper", selected: false, ready: false },
      { from: "helper", to: "20", selected: false, ready: false });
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
    const nodes = [{ id: "host", label: "Host", owner: true }, { id: "sfu", label: "SFU", kind: "sfu" as const },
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

  it("keeps people and names clear of links and uses direct paths where possible across desktop and mobile", () => {
    const roomNodes: RouteGraphNode[] = ["self", "friend", "guest", "host"].map(id => ({ id, label: id }));
    const roomEdges: RouteGraphEdge[] = [joined("self", "host"), joined("friend", "host"), joined("friend", "self")];
    for (const width of [337, 640]) {
      const drawing = routeGraphDrawing(roomNodes, null, roomEdges, width);
      assertDisjoint(`room-${width}`, drawing);
      expect(drawing.lines.map(line => line.length)).toEqual([2, 2, 2]);
      expect(drawing.lines[0][0]).not.toEqual(drawing.lines[2][drawing.lines[2].length - 1]);
    }

    const fanNodes: RouteGraphNode[] = [
      { id: "host", label: "Host", owner: true },
      { id: "sfu", label: "SFU", kind: "sfu" },
      { id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" },
    ];
    const fanEdges: RouteGraphEdge[] = [
      joined("host", "sfu", { route: "sfu" }),
      joined("sfu", "a", { route: "sfu" }),
      joined("sfu", "b", { route: "sfu" }),
      joined("sfu", "c", { route: "sfu" }),
    ];
    const fanDesktop = routeGraphDrawing(fanNodes, "host", fanEdges, 640);
    const byId = new Map(fanDesktop.cards.map(card => [card.person.id, card]));
    expect(byId.get("host")!.box.top).toBe(byId.get("sfu")!.box.top);
    expect(byId.get("sfu")!.box.top).toBe(byId.get("b")!.box.top);
    expect(fanDesktop.lines[0]).toHaveLength(2);
    expect(fanDesktop.lines[1]).toHaveLength(2);
    for (const width of [260, 337, 640]) {
      const fan = width === 640 ? fanDesktop : routeGraphDrawing(fanNodes, "host", fanEdges, width);
      assertDisjoint(`fan-${width}`, fan);
      expect(new Set(fan.lines.slice(1).map(([start]) => start.y)).size).toBe(3);
    }

    const chainNodes: RouteGraphNode[] = [
      { id: "host", label: "Momo", owner: true },
      { id: "sfu", label: "SFU", kind: "sfu" },
      { id: "self", label: "Nori", you: true },
      { id: "friend", label: "Kiki" },
    ];
    const chainEdges: RouteGraphEdge[] = [
      joined("host", "sfu", { route: "sfu" }),
      joined("sfu", "self", { route: "sfu" }),
      joined("self", "friend"),
    ];
    assertDisjoint("chain-mobile", routeGraphDrawing(chainNodes, "host", chainEdges, 337));
    assertDisjoint("chain-desktop", routeGraphDrawing(chainNodes, "host", chainEdges, 640));

    // Single layout owner: routeGraphDrawing card centers come directly from routeGraphLayout.
    const layout = routeGraphLayout(fanNodes, "host", fanEdges, 640);
    for (const card of fanDesktop.cards) {
      const point = layout.points.get(card.person.id)!;
      expect(card.x).toBe(point.x);
      expect((card.box.top + card.box.bottom) / 2).toBeCloseTo(point.y, 1);
    }

    // Mixed connected/pending SFU fan-out paints pending branches before confirmed branches.
    const mixedEdges: RouteGraphEdge[] = [
      joined("host", "sfu", { route: "sfu" }),
      joined("sfu", "a", { route: "sfu", ready: true }),
      joined("sfu", "b", { route: "sfu", ready: false }),
      joined("sfu", "c", { route: "sfu", ready: true }),
    ];
    const mixedHtml = renderToStaticMarkup(createElement(RouteGraph, { nodes: fanNodes, rootId: "host", edges: mixedEdges }));
    const pendingPos = mixedHtml.indexOf('class="lr-route-edge is-sfu is-pending"');
    const confirmedPos = mixedHtml.indexOf('class="lr-route-edge is-sfu"');
    expect(pendingPos).toBeGreaterThan(-1);
    expect(confirmedPos).toBeGreaterThan(pendingPos);
  });

  it("describes each connection of the room owner in the caption, announcement and reader list", async () => {
    setCopy({ lang: "zh" });
    const nodes: RouteGraphNode[] = [
      ...[1, 2].map(number => ({ ...endpoint("Ada", number), owner: true, you: number === 2, endpointLabel: `连接 ${number}` })),
      { id: "bo", label: "Bo" }, { id: "dora", label: "Dora" },
    ];
    const edges = [joined("Ada-2", "bo"), joined("dora", "Ada-2")];
    const { root, container, dispatch } = mountReactDOM();
    try {
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: null, edges })));
      const status = Array.from(container.getElementsByTagName("span")).find(span => span.getAttribute("role") === "status")!;
      const expected = "Ada（房主）的连接 1 暂无连线；你使用的连接 2 已与 Bo、Dora 建立连接。";
      expect(container.getElementsByTagName("li")[0].textContent).toBe(expected);
      await act(() => dispatch("keydown", container.getElementsByTagName("div")[0], "ArrowRight"));
      expect(status.textContent).toBe(expected);
      expect(container.getElementsByTagName("p")[0].textContent).toBe(expected);
      expect(container.getElementsByTagName("p")[0].getAttribute("aria-hidden")).toBe("true");
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("decouples transient hover and keyboard focus emphasis from layout and announces keyboard selection", async () => {
    setCopy({ lang: "zh" });
    const nodes: RouteGraphNode[] = [
      { id: "host", label: "Momo", owner: true },
      { id: "self", label: "Nori", you: true },
      { id: "friend", label: "Kiki" },
    ];
    const edges: RouteGraphEdge[] = [joined("host", "self"), joined("self", "friend")];
    const drawSpy = vi.spyOn(routeDrawing, "routeGraphDrawing");
    const { root, container, dispatch } = mountReactDOM();
    const dispatchRoot = (type: string, target: unknown, relatedTarget: unknown = null) => {
      const listener = vi.mocked(container.addEventListener).mock.calls
        .find(([name, , capture]) => name === type && !capture)![1] as (event: object) => void;
      listener({ type, target, relatedTarget, button: 0 });
    };
    try {
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: "host", edges })));
      const initialCalls = drawSpy.mock.calls.length;
      const route = container.getElementsByTagName("div")[0];
      const svg = container.getElementsByTagName("svg")[0];
      const status = Array.from(container.getElementsByTagName("span"))
        .find(span => span.getAttribute("role") === "status")!;
      const nodeGroups = Array.from(container.getElementsByTagName("g"))
        .filter(group => group.getAttribute("class") === "c3-route-node");
      expect(status).toBeDefined();
      expect(status.getAttribute("aria-live")).toBe("polite");
      expect(status.getAttribute("aria-atomic")).toBe("true");
      expect(status.textContent).toBe("");
      expect(svg.hasAttribute("data-focus-active")).toBe(false);

      await act(() => dispatch("keydown", route, "ArrowRight"));
      const firstAnnouncement = status.textContent;
      expect(svg.getAttribute("data-focus-active")).toBe("true");
      expect(firstAnnouncement).toBe("Momo（房主） 直接向 Nori 发送画面。");
      expect(drawSpy.mock.calls.length).toBe(initialCalls);

      await act(() => dispatch("keydown", route, "ArrowRight"));
      const secondAnnouncement = status.textContent;
      expect(svg.getAttribute("data-focus-active")).toBe("true");
      expect(secondAnnouncement).toBe("Nori（你） 直接从 Momo 接收画面；直接向 Kiki 发送画面。");
      expect(secondAnnouncement).not.toBe(firstAnnouncement);
      expect(drawSpy.mock.calls.length).toBe(initialCalls);

      // Stray pointer leave off the SVG must not clobber active keyboard emphasis.
      await act(() => dispatchRoot("mouseout", svg, null));
      expect(svg.getAttribute("data-focus-active")).toBe("true");
      expect(status.textContent).toBe(secondAnnouncement);

      await act(() => dispatch("keydown", route, "Escape"));
      expect(svg.hasAttribute("data-focus-active")).toBe(false);
      expect(status.textContent).toBe("");
      expect(drawSpy.mock.calls.length).toBe(initialCalls);

      // Pointer hover highlights visually while keeping the live status silent.
      await act(() => dispatchRoot("mouseover", nodeGroups[0], null));
      expect(svg.getAttribute("data-focus-active")).toBe("true");
      expect(nodeGroups[0].getAttribute("data-active")).toBe("true");
      expect(container.getElementsByTagName("p")[0].textContent).toBe(firstAnnouncement);
      expect(status.textContent).toBe("");
      expect(drawSpy.mock.calls.length).toBe(initialCalls);

      await act(() => dispatchRoot("mouseout", nodeGroups[0], null));
      expect(svg.hasAttribute("data-focus-active")).toBe(false);
      expect(status.textContent).toBe("");
      expect(drawSpy.mock.calls.length).toBe(initialCalls);

      // Touch selection survives leaving the node and toggles off on a second tap.
      await act(() => dispatch("click", nodeGroups[0]));
      await act(() => dispatchRoot("mouseout", nodeGroups[0], null));
      expect(nodeGroups[0].getAttribute("data-selected")).toBe("true");
      expect(container.getElementsByTagName("p")[0].textContent).toBe(firstAnnouncement);
      expect(status.textContent).toBe("");
      await act(() => dispatch("click", nodeGroups[0]));
      expect(container.getElementsByTagName("p")).toHaveLength(0);
      expect(svg.hasAttribute("data-focus-active")).toBe(false);
      expect(drawSpy.mock.calls.length).toBe(initialCalls);
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("flashes settled edges only after transitioning from pending to confirmed and clears on animationend or revert", async () => {
    const nodes: RouteGraphNode[] = [
      { id: "host", label: "Momo", owner: true },
      { id: "self", label: "Nori", you: true },
    ];
    const { root, container } = mountReactDOM();
    const edgePath = () => Array.from(container.getElementsByTagName("path"))
      .find(el => el.getAttribute("class")?.includes("lr-route-edge"))!;
    const dispatchAnimationEnd = (target: unknown) => {
      const listener = vi.mocked(container.addEventListener).mock.calls
        .find(([name, , capture]) => name === "animationend" && !capture)?.[1] as ((event: object) => void) | undefined;
      listener?.({ type: "animationend", target, bubbles: true });
    };
    try {
      // Initially confirmed edge does not flash.
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: "host", edges: [joined("host", "self", { ready: true })] })));
      expect(edgePath().getAttribute("class")).toBe("lr-route-edge is-p2p");

      // Dropping to pending marks the edge as pending without settled flash.
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: "host", edges: [joined("host", "self", { ready: false })] })));
      expect(edgePath().getAttribute("class")).toBe("lr-route-edge is-p2p is-pending");

      // Confirming a previously pending edge triggers the one-shot settled flash.
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: "host", edges: [joined("host", "self", { ready: true })] })));
      expect(edgePath().getAttribute("class")).toBe("lr-route-edge is-p2p is-settled");

      // animationend clears is-settled.
      await act(() => dispatchAnimationEnd(edgePath()));
      expect(edgePath().getAttribute("class")).toBe("lr-route-edge is-p2p");

      // Reverting back to pending also clears is-settled without sticking.
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: "host", edges: [joined("host", "self", { ready: false })] })));
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: "host", edges: [joined("host", "self", { ready: true })] })));
      expect(edgePath().getAttribute("class")).toBe("lr-route-edge is-p2p is-settled");
      await act(() => root.render(createElement(RouteGraph, { nodes, rootId: "host", edges: [joined("host", "self", { ready: false })] })));
      expect(edgePath().getAttribute("class")).toBe("lr-route-edge is-p2p is-pending");
    } finally {
      await act(() => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
