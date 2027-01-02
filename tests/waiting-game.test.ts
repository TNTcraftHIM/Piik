import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MASCOT } from "../src/client/components/living/mascot";
import { mountReactDOM } from "./fixtures/react-dom";
import { WaitingGame, WaitingGameInvite } from "../src/client/components/living/WaitingGame";
import { LoadingStatus } from "../src/client/components/living/WaitingStatus";
import { setCopy } from "../src/client/ui/copy";
import { Climb, EDGE, LAYER, tempo, type Slider } from "../src/client/waiting-game/climb";

const FRAME = 1 / 120;
/** From a press held so long to standing on a pile of one, two or three, at a tempo of one. */
const HOLD = [0, .09, .12, .3], LANDING = [0, .45, .467, .475];

function seeded(seed: number) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** One slider and one tap, for a figure on the couch. */
function alone(slider: Partial<Slider>, tap = Infinity) {
  const hit = vi.fn(), climb = new Climb({ hit }), half = slider.half ?? 43;
  climb.sliders.push({ layers: 1, side: 1, half, x: EDGE + half, speed: 240, stops: [], ...slider });
  for (let time = 0; time < 2 && climb.sliders.length && !climb.over; time += FRAME) {
    if (time >= tap) { climb.press(); climb.release(); tap = Infinity; }
    climb.step(FRAME);
  }
  return { height: climb.height, hits: hit.mock.calls.length };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("the waiting game", () => {
  it("jumps higher the longer the key is held", () => {
    const top = (held: number) => {
      const climb = new Climb();
      let top = 0;
      climb.press();
      for (let time = 0; climb.airborne; time += FRAME) {
        if (time >= held) climb.release();
        climb.step(FRAME);
        top = Math.max(top, climb.lift);
      }
      return top;
    };
    // The lightest tap clears a cushion, and only a held key stands easily on three.
    expect(top(0)).toBeGreaterThan(2 * LAYER);
    expect(top(.3)).toBeGreaterThan(top(0) + LAYER);
  });

  it("is over when a cushion meets a figure that stayed down, and grows by the pile the figure lands on", () => {
    expect(alone({})).toEqual({ height: 0, hits: 1 });
    expect(alone({}, .4)).toEqual({ height: 1, hits: 0 });
    expect(alone({ layers: 2, half: 38 }, .4)).toEqual({ height: 2, hits: 0 });
  });

  it("lets a paper plane pass over a figure that stays down and throws one off that jumps into it", () => {
    expect(alone({ layers: 0, half: 16 }).hits).toBe(0);
    expect(alone({ layers: 0, half: 16 }, .5).hits).toBe(1);
  });

  it("gets harder without end, and never asks for what cannot be done", () => {
    expect([0, 20, 60, 200].map(tempo)).toEqual([0, 20, 60, 200].map(tempo).toSorted((a, b) => a - b));
    for (let seed = 1; seed <= 24; seed++) {
      const climb = new Climb({}, seeded(seed));
      let held = 0;
      for (let time = 0; climb.height < 120 && !climb.over && time < 400; time += FRAME) {
        const pace = tempo(climb.height), plane = climb.sliders.find(slider => !slider.layers && slider.x * slider.side > -36);
        if ((held -= FRAME) <= 0) climb.release();
        // A player without a slip: each cushion is jumped at its distance, and a plane is let pass first.
        for (const { layers, side, x, speed, stops, bluff } of climb.sliders) {
          const way = x * side / speed;
          if (!layers || bluff || stops.length || way < 0 || climb.airborne || way > LANDING[layers]!) continue;
          if (plane && (plane.x * plane.side + 34) / plane.speed + Math.max(0, plane.stops[0]?.wait ?? 0) < .6) continue;
          climb.press();
          held = HOLD[layers]! / pace;
        }
        climb.step(FRAME);
      }
      expect(climb.height, `seed ${seed}`).toBeGreaterThanOrEqual(120);
    }
  });

  it("shares the same Piika drawing with the independent HTML loading panel", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8"), figure = html.split('id="entry-piika"')[1]!.split("</svg>")[0]!;
    const { frame, antenna, feet, leftEye, wink } = MASCOT;
    for (const part of [antenna, feet, wink]) expect(figure).toContain(part);
    expect(figure).toContain(`<rect x="${frame.x}" y="${frame.y}" width="${frame.width}" height="${frame.height}" rx="${frame.rx}"/>`);
    expect(figure).toContain(`<circle cx="${leftEye.cx}" cy="${leftEye.cy}" r="${leftEye.r}"`);
  });
});

it("keeps an ordinary status free of game controls even after the game arrives", () => {
  setCopy({ lang: "en" });
  vi.stubGlobal("window", { __piikWaitingGame: { lend: vi.fn() } });
  for (const compact of [true, false]) {
    const rendered = renderToStaticMarkup(createElement(LoadingStatus, { label: "common.loading", compact }));
    expect(rendered).not.toContain("waiting-game");
    expect(rendered).not.toContain("Cushion stack");
  }
});

it("only downloads for a lasting wait, attaches on late arrival and releases the wait", async () => {
  setCopy({ lang: "en" });
  vi.useFakeTimers();
  const { root, container } = mountReactDOM();
  const load = vi.fn(), release = vi.fn(), lend = vi.fn(() => release);
  Object.assign(window, { __piikLoadWaitingGame: load });
  const show = () => act(() => root.render(createElement("div", null, createElement(WaitingGame), createElement(WaitingGameInvite))));
  try {
    await show();
    await act(() => root.render(null));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(load).not.toHaveBeenCalled();
    await show();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(load).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Tap the picture");
    expect(container.getElementsByTagName("button")[0].hasAttribute("disabled")).toBe(true);
    await act(() => {
      window.__piikWaitingGame = { lend, fitsPicture: () => true };
      window.dispatchEvent(new Event("piik:waiting-game-ready"));
    });
    expect(lend).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Tap the picture");
    expect(container.getElementsByTagName("button")[0].hasAttribute("disabled")).toBe(false);
  } finally {
    await act(() => root.unmount());
  }
  expect(release).toHaveBeenCalledOnce();
});
