/** A round of the waiting game without its drawing: a figure on a growing tower of cushions, and one key. A press jumps
 *  and holding it jumps higher; a cushion that slides under the landing figure makes the tower taller, and one that meets
 *  it from the side ends the round. Lengths are CSS pixels at full size, heights count upward, times are seconds at a
 *  tempo of one. */

/** The whole round plays faster as the tower grows, jump and cushions alike, so a cushion is answered at the same
 *  distance all the way up. The tempo rises quickly at first and never stops rising. */
export const tempo = (height: number): number => .95 + .45 * (1 - Math.exp(-height / 26)) + height * .004;

export const LAYER = 20;
/** From the middle of the field, where the figure stands, to either edge. */
export const EDGE = 170;

/** A held key keeps the light gravity of the way up. Letting go takes most of the rise that is left, and the shortest tap
 *  still clears a cushion. */
const LEAP = 600, LIGHT = 1_900, HEAVY = 2_200, LET_GO = 330, TAP = .09;
/** A press this shortly before a landing jumps from it. Seconds of the person's own. */
const EARLY = .11;

/** Half the width a cushion can hit, how far the middle of the figure may stand over its end, and how low a foot may
 *  catch its rim. */
const BODY = 15, TOE = 11, RIM = 10;
/** Half the width of a pile. A taller one reaches the figure's feet sooner, so it is narrower. */
const HALF = [0, 43, 38, 31];
/** How near to the middle a landing is exact. That many of them throw the figure up, and so many cushions fill the gap. */
const EXACT = 8, THROW = 3, THROW_LEAP = 830;
export const CHARGE = 3;
/** The paper plane passes over a figure that stands, and meets one whose feet have left the ground this far. */
const PLANE_HALF = 16, PLANE_LIFT = 8;

const SPEED = 240, PLANE_SPEED = 290;
/** What a slider shows at the edge before it sets out, for how long at least, and the rest between two turns. */
const PEEK = 26, NOTICE = .2, REST = .2;
/** In a turn of two steps: what the second leaves after the latest good answer to the first, and what a cushion that
 *  stops and sets out again leaves to see it. */
const SLACK = .22, ANSWER = .46;

export interface Slider {
  /** Cushions in the pile. None is the paper plane. */
  layers: number;
  /** The side it comes from. */
  side: 1 | -1;
  /** Its middle, and half its width. */
  x: number;
  half: number;
  speed: number;
  /** How far from the middle it stops, and for how long. */
  stops: { at: number; wait: number }[];
  /** It only shows itself, and turns back after its stop. */
  bluff?: boolean;
}

/** What a turn asks for. A kind first comes alone when the tower reaches its height, and is then mixed in by weight. */
type Turn = "one" | "two" | "three" | "brake" | "plane" | "pair" | "bluff" | "chase";
const TURNS: readonly (readonly [turn: Turn, height: number, weight: number])[] = [
  ["one", 0, 3], ["two", 4, 3], ["three", 9, 2], ["brake", 15, 2], ["plane", 21, 2], ["pair", 28, 2], ["bluff", 36, 2], ["chase", 44, 2],
];
/** From here on a turn of two steps may bring a pile too. */
const MIXED = 52;

export interface ClimbEvents {
  jump?(): void;
  /** It stands again: on a slider so far from its middle, or back where it was. */
  land?(on: Slider | undefined, off: number, exact: boolean): void;
  /** One cushion more slipped under the figure that was thrown up. */
  stack?(): void;
  hit?(by: Slider): void;
}

export class Climb {
  /** The height of the tower in cushions. */
  height = 0;
  /** The feet over the tower, and how fast they rise. */
  lift = 0;
  rise = 0;
  /** Exact landings since it was last thrown up. */
  charge = 0;
  sliders: Slider[] = [];
  over = false;

  #events: ClimbEvents;
  #random: () => number;
  #aloft = 0;
  #held = false;
  #pressed = Infinity;
  #thrown = 0;
  #rest = .5;
  #met = new Set<Turn>();
  #last?: Turn;

  constructor(events: ClimbEvents = {}, random = Math.random) {
    this.#events = events;
    this.#random = random;
  }

  get airborne(): boolean { return this.#aloft > 0; }

  press(): void {
    this.#held = true;
    if (this.airborne) this.#pressed = 0;
    else this.#jump(LEAP);
  }

  release(): void { this.#held = false; }

  /** After an interruption: what was on its way is gone, and the next turn takes its time. */
  breathe(): void {
    this.sliders = [];
    this.#rest = .8;
  }

  step(elapsed: number): void {
    if (this.over) return;
    this.#pressed += elapsed;
    const dt = elapsed * tempo(this.height);
    if (this.airborne) this.#fly(dt);
    for (const slider of this.sliders) this.#slide(slider, dt);
    if (!this.sliders.length && !this.#thrown && (this.#rest -= dt) <= 0) this.#turn();
  }

  #jump(leap: number): void {
    this.#aloft = Number.MIN_VALUE;
    this.#pressed = Infinity;
    this.rise = leap;
    this.#events.jump?.();
  }

  #fly(dt: number): void {
    this.#aloft += dt;
    const held = this.#thrown || this.#held || this.#aloft < TAP;
    if (!held) this.rise = Math.min(this.rise, LET_GO);
    this.rise -= (held && this.rise > 0 ? LIGHT : HEAVY) * dt;
    this.lift += this.rise * dt;
    if (this.#thrown && this.lift >= LAYER) {
      this.#thrown--;
      this.#grow(1);
      this.#events.stack?.();
    }
    if (this.lift <= 0) this.#land();
  }

  #slide(slider: Slider, dt: number): void {
    const { layers, side, half, stops } = slider, [stop] = stops;
    if (stop && slider.x * side <= stop.at) {
      stop.wait -= dt;
      if (stop.wait > 0) return;
      stops.shift();
    }
    slider.x -= slider.speed * dt * (slider.bluff && !stops.length ? -side : side);
    const away = slider.x * side, top = layers * LAYER;
    if (Math.abs(away) > EDGE + half) this.#drop(slider);
    else if (this.#thrown) return;
    else if (!layers) {
      if (Math.abs(away) < BODY + half && this.lift > PLANE_LIFT) this.#hit(slider);
    } else if (this.airborne && this.rise <= 0 && this.lift <= top && this.lift > top - RIM && Math.abs(away) < half + TOE) {
      this.#drop(slider);
      this.#grow(layers);
      this.#land(slider);
    } else if (away > 0 && away - half < BODY && this.lift <= top - RIM) this.#hit(slider);
  }

  #drop(slider: Slider): void { this.sliders = this.sliders.filter(other => other !== slider); }

  /** The tower grows under the figure, which keeps its place in the air. */
  #grow(layers: number): void {
    this.height += layers;
    this.lift -= layers * LAYER;
  }

  #land(on?: Slider): void {
    const off = on?.x ?? 0, exact = !!on && Math.abs(off) <= EXACT;
    this.lift = this.rise = this.#aloft = 0;
    if (exact) this.charge++;
    this.#events.land?.(on, off, exact);
    if (this.charge === CHARGE) {
      this.charge = 0;
      this.#thrown = THROW;
      this.sliders = [];
      this.#jump(THROW_LEAP);
    } else if (this.#pressed < EARLY) this.#jump(LEAP);
  }

  #hit(by: Slider): void {
    this.over = true;
    this.#events.hit?.(by);
  }

  #turn(): void {
    const { height } = this, random = this.#random, known = TURNS.filter(([, from]) => from <= height);
    const fresh = known.find(([turn]) => !this.#met.has(turn));
    // The same turn twice in a row asks nothing new, except the plain one.
    const choices = fresh ? [fresh] : known.filter(([turn]) => turn === "one" || turn !== this.#last);
    let draw = random() * choices.reduce((sum, [, , weight]) => sum + weight, 0);
    const [turn] = choices.find(([, , weight]) => (draw -= weight) < 0)!;
    this.#met.add(turn);
    this.#last = turn;
    this.#rest = REST;

    const side = random() < .5 ? 1 : -1, other = side === 1 ? -1 : 1;
    const notice = NOTICE * (fresh ? 2 : 1 + random());
    const add = (layers: number, from: 1 | -1, wait: number): Slider => {
      const half = HALF[layers] || PLANE_HALF, speed = layers ? SPEED * (.95 + random() * .1) : PLANE_SPEED;
      const slider = { layers, side: from, half, x: from * (EDGE + half), speed, stops: [{ at: EDGE + half - PEEK, wait }] };
      this.sliders.push(slider);
      return slider;
    };
    const pile = () => height >= MIXED && random() < .4 ? 2 : 1;
    /** From setting out to meeting the figure. */
    const travel = (slider: Slider) => (EDGE - PEEK - BODY) / slider.speed;
    switch (turn) {
      case "one": add(1, side, notice); break;
      case "two": add(2, side, notice); break;
      case "three": add(3, side, notice); break;
      case "plane": add(0, side, notice); break;
      // The stop outlasts a jump that the first start provoked.
      case "brake": {
        const slider = add(pile(), side, notice);
        slider.stops.push({ at: BODY + slider.half + slider.speed * ANSWER, wait: .5 });
        break;
      }
      case "pair": {
        const first = add(pile(), side, notice), second = add(pile(), other, 0);
        second.stops[0]!.wait = notice + travel(first) + (2 * first.half + TOE + BODY) / first.speed + SLACK - travel(second);
        break;
      }
      case "bluff":
        add(1, side, notice).bluff = true;
        add(pile(), other, notice).stops.unshift({ at: Infinity, wait: notice });
        break;
      case "chase": {
        const plane = add(0, side, notice), cushion = add(pile(), random() < .5 ? side : other, 0);
        cushion.stops[0]!.wait = notice + travel(plane) + 2 * (BODY + PLANE_HALF) / plane.speed + SLACK - travel(cushion);
        break;
      }
    }
  }
}
