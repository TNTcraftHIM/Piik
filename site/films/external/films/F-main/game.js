// F-main · the one game the film shares, drawn with care as a sample of a real game: an original
// little platformer, the same level, figures and HUD wherever it is shown. A round bun with a curl on top runs and
// hops in its player's colour (阿团 green, 阿点 purple, 小圆 blue, 大聪明 orange) over a ground of grass and brick
// earth, under far pink mesas and near green bushes that scroll at their own speeds; pink gems turn and twinkle; the
// pit is a dark mouth with yellow eyes and a grin; a yellow flag is the goal; three hearts and the gem count are the
// HUD. It is printed as the film prints: pale tints, every fill a little off register over a paper knockout, a blue
// marker line that boils eight times a second. One script for the whole film, so every screen that calls set(t) with
// the same t shows the same instant: the opening's highlight (a chain of gems over the mouth, a dive onto a giant gem
// that bursts), the run (gems on the beats, the delay beat's pit, ball, spikes and cannon), the pit 阿团 cannot get
// past and 阿点's clean run over it, the same pit with four players, the stop's highlight, the poster's run with all
// four. No title, figure, block, coin or HUD of an existing game.
// Every frame is a pure function of film time (engine/ENGINE.md).
import { s } from '../../engine/core.js';
import { clamp, lerp, E, ring, rng, hop, spring, TAU } from '../S-kit/kit.js';
import { CASTC } from '../S-kit/cast.js';
import { T, B } from './story.js';
import { PAPER, BLUE, PINK, YEL, F } from './look.js';

const f2 = v => (+v).toFixed(2);
const arc4 = q => (q <= 0 || q >= 1 ? 0 : 4 * q * (1 - q));
/** The players' colours: the cast's own print colours. */
export const PLAYER = CASTC.riso;
export const PLAYERS = ['tuan', 'dian', 'yuan', 'cong'];
const INK = { sky: '#D9EEFF', far: '#FBD3E9', mid: '#C3ECCD', grass: '#97DD73', earth: '#F6B065', seam: '#D98546', pit: '#2B3275', dark: '#1F1D3B' };

// ---------------------------------------------------------------- the run's script (film seconds)
// (owned here; pics.js's earlier runner, which the style films still draw, reads the same script)
export const V = 0.5; // scroll, picture widths a second
const STOPS = [[T.charge, T.homesOut]]; // the run stands while the big cannon charges and fires
export const stopped = t => STOPS.reduce((m, [a, b]) => m + clamp(t - a, 0, b - a), 0);
const beatsIn = (a, b) => { const o = []; for (let x = a; x < b - 1e-6; x += 0.5) o.push(+x.toFixed(3)); return o; };
/** Gems on the beats while the game runs in a tile (the hero hops to each). */
export const COINS = [...beatsIn(T.shareClick + 0.5, T.homesIn), ...beatsIn(T.back, T.fall[0] - 0.5), ...beatsIn(B.popout + 0.5, T.stopCoins[0] - 0.5),
  ...beatsIn(T.poster + 0.5, T.wow)];
/** The run's hops: [take-off, length, height in u]. */
export const JUMPS = [
  ...COINS.map(c => [c - 0.18, 0.36, 9]),
  [T.jump, 0.42, 20], [T.dbl[0], 0.42, 12], [T.dbl[1], 0.3, 22], [T.cheer, 0.4, 14], [T.wow - 0.3, 0.3, 16],
];
export const GAPS = [T.jump + 0.2];
/** The poster's run is everyone's (远程同乐): the friends in a row behind the hero, ROW u apart (a figure's width). */
const FRIENDS = ['dian', 'yuan', 'cong'], ROW = 13;
/** The second hop of the double jump clears the spikes before the run stands still for the cannon. */
export const SPIKES = [T.dbl[1] + 0.05];
/**
 * The opening's highlight and the stop's: launched over the mouth at `from`, the hero takes the gems of `coins` on
 * its way up and dives onto the giant gem, which bursts on `to` (the earlier runner, pics.js, raises a flag on `flag`).
 */
export const LEAPS = [
  { from: -0.4, to: T.land, coins: T.coins, flag: T.land },
  { from: T.stopCoins[0] - 0.4, to: T.stopLand, coins: T.stopCoins, flag: T.stopLand },
];
/** What the giant gem's burst adds to the count (rolled up on the HUD), and where it stands: x of the width, y of the height. */
const BONUS = 20;
export const BIG_GEM = [0.84, 0.66];

// ---------------------------------------------------------------- the pit level (help and party)
/** Its places: x in fractions of the picture's width, heights in u (a hundredth of its height) above the ground. */
const LV = { edge0: 0.3, aX: 0.425, aW: 0.12, aY: 9, bX: 0.565, bAmp: 0.04, bW: 0.095, bY: 16, edge1: 0.7, flag: 0.885, run: 0.78 };
/** Platform B slides to and fro once a second (nearest to A where 阿点's second hop lands on it). */
const bAt = t => LV.bX + LV.bAmp * Math.cos(TAU * (t - (T.helpHops[1] + HOP)) + Math.PI);
const HOP = 0.28; // a hop's length (s)
/** 阿点's three clicks that take 阿团's hero over the pit (to A, to B, to the far ledge); it runs on to the flag. */
export const HELP_HOPS = [T.helpHops[0], T.helpHops[1], T.helpHops[2]];
/**
 * The party: each player's presses, [t, where]. A press hops that player's own figure to the next place (A, B, the
 * far ledge, the flag); 'fall' is the press that jumps short into the mouth, after which the figure stands at its
 * start again. All four press inside the party beat; 阿团 reaches the flag on T.summit. Staged like a queue so no two
 * figures cover each other: A holds two (one at each end), B one, the ledges a figure's width apart. On the beat
 * grid, one press at a time and never more than four presses in a second.
 */
export const HOPS = {
  tuan: [[B.party + 1.5, 'A'], [B.party + 2.0, 'B'], [B.party + 2.75, 'far'], [T.summit - HOP, 'flag']],
  dian: [[B.party + 1.75, 'A'], [B.danmaku, 'B'], [B.danmaku + 0.5, 'far'], [T.summit + 0.25 - HOP, 'flag']],
  yuan: [[B.party + 2.25, 'A'], [B.danmaku + 0.75, 'B']],
  cong: [[B.party + 2.5, 'fall'], [B.danmaku + 0.25, 'A']],
};
/** When each player's hand arrives in the game (阿团 plays from the start). */
export const JOIN = { tuan: B.party - 0.15, dian: T.join[0], yuan: T.join[1], cong: T.join[2] };
const START = { tuan: 0.05, dian: 0.12, yuan: 0.19, cong: 0.26 };
/** Where each stands on A (B: 0.6 of it), as a fraction of the width: two at a time, one at each end. */
const SPOT = { tuan: -0.04, dian: 0.04, yuan: -0.04, cong: 0.04 };
const FLAGSPOT = { tuan: -4, dian: 6, yuan: -10, cong: 12 }; // (u from the flag)
const FAR = { tuan: 0.74, dian: 0.81, yuan: 0.83, cong: 0.87 };
/** Gems collected so far (the HUD's count): the opening's three, the run's, the three over the pit, the stop's. */
const GEM_TIMES = [...T.coins, ...COINS, HELP_HOPS[0] + HOP / 2, HELP_HOPS[1] + HOP / 2, HELP_HOPS[2] + HOP / 2, ...T.stopCoins].sort((a, b) => a - b);
/** The count: the gems taken so far and each giant gem's bonus, rolled up over ROLL seconds after its burst. */
const ROLL = 0.4;
const gemsBy = t => {
  let n = 0;
  for (const g of GEM_TIMES) if (g <= t) n++;
  for (const L of LEAPS) n += Math.round(BONUS * E.out2(clamp((t - L.to) / ROLL)));
  return n;
};
const heartsAt = t => (t >= B.party - 0.15 ? 3 : 3 - T.fall.filter(f => t >= f).length);

let UID = 0;
/**
 * The print in the game's own units: layers whose fills lie under their boiling line, and a shape that is a paper
 * knockout, its colour a little off register (multiply) and its blue line. The boil's size follows u, so a game on
 * a phone in the wide room wobbles as much, for its size, as the one filling the frame.
 */
function printer(svg, u) {
  const id = `fmGame${++UID}`;
  const defs = svg.querySelector(':scope > defs') || s('defs', {}, svg);
  const f = s('filter', { id, x: '-4%', y: '-4%', width: '108%', height: '108%' }, defs);
  const turb = s('feTurbulence', { type: 'fractalNoise', baseFrequency: (0.18 / u).toFixed(4), numOctaves: 2, seed: 1, result: 'n' }, f);
  s('feDisplacementMap', { in: 'SourceGraphic', in2: 'n', scale: f2(0.6 * u), xChannelSelector: 'R', yChannelSelector: 'G' }, f);
  const reg = [0.42 * u, 0.3 * u], lw = 0.5 * u;
  let n0 = 0;
  return {
    defs, lw,
    step(t) { const n = 1 + (Math.floor(t * 8) % 3); if (n !== n0) { turb.setAttribute('seed', n); n0 = n; } },
    layer(parent) { const g = s('g', {}, parent); return { g, f: s('g', {}, g), l: s('g', { filter: `url(#${id})` }, g) }; },
    shape(L, tag, attrs, colour, w = lw) {
      s(tag, { ...attrs, fill: PAPER }, L.f);
      const c = s(tag, { ...attrs, fill: colour, transform: `translate(${f2(reg[0])} ${f2(reg[1])})` }, L.f);
      c.style.mixBlendMode = 'multiply';
      if (w) s(tag, { ...attrs, fill: 'none', stroke: BLUE, 'stroke-width': f2(w), 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, L.l);
    },
    line(L, d, w = lw) { return s('path', { d, fill: 'none', stroke: BLUE, 'stroke-width': f2(w), 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, L.l); },
  };
}
/** A thing that moves: its fills and its line in a layer, one transform for both. */
function sprite(L) {
  const sf = s('g', {}, L.f), sl = s('g', {}, L.l);
  return {
    f: sf, l: sl, L: { f: sf, l: sl },
    set(tr, on = true) { const d = on ? '' : 'none'; sf.style.display = d; sl.style.display = d; if (on) { sf.setAttribute('transform', tr); sl.setAttribute('transform', tr); } },
  };
}

// ---------------------------------------------------------------- the hero: a round bun with a curl, big eyes, two feet
const BUN = u => `M${f2(-6.3 * u)} ${f2(-2.2 * u)}C${f2(-6.8 * u)} ${f2(-9.4 * u)} ${f2(-3.7 * u)} ${f2(-12.8 * u)} 0 ${f2(-12.8 * u)}C${f2(3.7 * u)} ${f2(-12.8 * u)} ${f2(6.8 * u)} ${f2(-9.4 * u)} ${f2(6.3 * u)} ${f2(-2.2 * u)}C${f2(5.9 * u)} ${f2(-0.5 * u)} ${f2(-5.9 * u)} ${f2(-0.5 * u)} ${f2(-6.3 * u)} ${f2(-2.2 * u)}Z`;
const CURL = u => `M${f2(-0.9 * u)} ${f2(-12.4 * u)}C${f2(-1.9 * u)} ${f2(-16 * u)} ${f2(2.5 * u)} ${f2(-17.6 * u)} ${f2(3.2 * u)} ${f2(-14.6 * u)}C${f2(2 * u)} ${f2(-15.6 * u)} ${f2(0.6 * u)} ${f2(-15 * u)} ${f2(1.2 * u)} ${f2(-12.5 * u)}Z`;
function figure(P, parent, colour, u) {
  const g = s('g', {}, parent);
  const body = s('g', {}, g);
  const feet = [0, 1].map(() => s('ellipse', { rx: f2(2.1 * u), ry: f2(1.25 * u), fill: BLUE }, body));
  const L = P.layer(body);
  P.shape(L, 'path', { d: CURL(u) }, colour);
  P.shape(L, 'path', { d: BUN(u) }, colour);
  const face = s('g', {}, body);
  for (const k of [-1, 1]) s('ellipse', { cx: f2(k * 4.3 * u), cy: f2(-4.7 * u), rx: f2(1.3 * u), ry: f2(0.72 * u), fill: '#FF7DBE', opacity: 0.85 }, face);
  const eyes = s('g', {}, face);
  const pupils = [-1, 1].map(k => {
    s('ellipse', { cx: f2(k * 2.2 * u), cy: f2(-7.6 * u), rx: f2(1.8 * u), ry: f2(2.25 * u), fill: '#FFFFFF', stroke: BLUE, 'stroke-width': f2(0.35 * u) }, eyes);
    return s('circle', { r: f2(1.05 * u), fill: INK.dark }, eyes);
  });
  const xs = s('path', { d: [-1, 1].map(k => `M${f2(k * 2.2 * u - 1.2 * u)} ${f2(-8.8 * u)}l${f2(2.4 * u)} ${f2(2.4 * u)}m${f2(-2.4 * u)} 0l${f2(2.4 * u)} ${f2(-2.4 * u)}`).join(''), fill: 'none', stroke: INK.dark, 'stroke-width': f2(0.7 * u), 'stroke-linecap': 'round' }, face);
  const happy = s('path', { d: [-1, 1].map(k => `M${f2(k * 2.2 * u - 1.5 * u)} ${f2(-7 * u)}q${f2(1.5 * u)} ${f2(-2.2 * u)} ${f2(3 * u)} 0`).join(''), fill: 'none', stroke: INK.dark, 'stroke-width': f2(0.7 * u), 'stroke-linecap': 'round' }, face);
  let last = '';
  return {
    /** st: x, y (feet), r (deg), sy (squash; the width answers), pose 'idle' | 'run' | 'air', ph (run phase), look (−1..1), face 'dot' | 'x' | 'happy', show */
    set({ x, y, r = 0, sy = 1, pose = 'idle', ph = 0, look = 0.6, face: fc = 'dot', show = true, o = 1 }) {
      g.style.display = show ? '' : 'none';
      if (!show) return;
      g.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(r)} 0 ${f2(-6 * u)})`);
      body.setAttribute('transform', `scale(${f2(1 / Math.sqrt(sy))} ${f2(sy)})`);
      g.setAttribute('opacity', f2(o));
      let a, b2;
      if (pose === 'run') { const sn = Math.sin(ph), cs = Math.cos(ph); a = [-1.9 + 1.8 * sn, -0.9 - 1.2 * Math.max(0, cs)]; b2 = [1.9 - 1.8 * sn, -0.9 - 1.2 * Math.max(0, -cs)]; }
      else if (pose === 'air') { a = [-1.6, -2.0]; b2 = [1.8, -1.4]; }
      else { a = [-2.6, -0.9]; b2 = [2.6, -0.9]; }
      feet[0].setAttribute('cx', f2(a[0] * u)); feet[0].setAttribute('cy', f2(a[1] * u));
      feet[1].setAttribute('cx', f2(b2[0] * u)); feet[1].setAttribute('cy', f2(b2[1] * u));
      pupils.forEach((p, i) => { p.setAttribute('cx', f2((i ? 2.2 : -2.2) * u + look * 0.6 * u)); p.setAttribute('cy', f2(-7.4 * u)); });
      if (fc !== last) { eyes.style.display = fc === 'dot' ? '' : 'none'; xs.style.display = fc === 'x' ? '' : 'none'; happy.style.display = fc === 'happy' ? '' : 'none'; last = fc; }
    },
  };
}

// ---------------------------------------------------------------- the picture
/**
 * The game in a w × hh picture. opts.players: the figures it draws ('tuan' alone, the four in the party). set(t)
 * draws film time t.
 */
export function gamePic(svg, w, hh) {
  const u = hh / 100, gy = 78 * u, HX = 0.3 * w;
  const P = printer(svg, u);
  const root = s('g', {}, svg);
  // the sky, the sun, the clouds
  s('rect', { width: w, height: hh, fill: INK.sky }, root);
  s('circle', { cx: f2(0.64 * w + 0.7 * u), cy: f2(16 * u + 0.5 * u), r: f2(7.5 * u), fill: PINK, opacity: 0.5 }, root);
  s('circle', { cx: f2(0.64 * w), cy: f2(16 * u), r: f2(7.5 * u), fill: YEL }, root);
  const sky = P.layer(root);
  const clouds = sprite(sky);
  for (const [cx, cy, k] of [[0.12, 0.16, 1], [0.5, 0.1, 0.8], [0.78, 0.26, 0.7], [1.12, 0.16, 1], [1.5, 0.1, 0.8], [1.78, 0.26, 0.7]]) {
    const d = `M${f2(w * cx - 5 * u * k)} ${f2(hh * cy + 3 * u * k)}a${f2(4 * u * k)} ${f2(4 * u * k)} 0 0 1 ${f2(3 * u * k)} ${f2(-6.5 * u * k)}a${f2(5.5 * u * k)} ${f2(5.5 * u * k)} 0 0 1 ${f2(10 * u * k)} ${f2(-1 * u * k)}a${f2(4 * u * k)} ${f2(4 * u * k)} 0 0 1 ${f2(4.5 * u * k)} ${f2(7.5 * u * k)}Z`;
    P.shape(clouds.L, 'path', { d }, '#FFFFFF');
  }
  // far pink mesas and near green bushes, each a strip two pictures wide that scrolls at its own speed
  const farL = P.layer(root), farS = sprite(farL);
  { let d = `M0 ${f2(gy)}`; for (let k = 0; k < 6; k++) { const x0 = k * w * 0.4; d += `L${f2(x0 + 0.04 * w)} ${f2(gy - 26 * u - (k % 2) * 8 * u)}Q${f2(x0 + 0.12 * w)} ${f2(gy - 33 * u - (k % 2) * 8 * u)} ${f2(x0 + 0.22 * w)} ${f2(gy - 27 * u - (k % 2) * 8 * u)}L${f2(x0 + 0.3 * w)} ${f2(gy - 10 * u)}L${f2(x0 + 0.4 * w)} ${f2(gy)}`; } P.shape(farS.L, 'path', { d: d + `V${f2(gy + 4 * u)}H0Z` }, INK.far); }
  const midL = P.layer(root), midS = sprite(midL);
  { let d = `M0 ${f2(gy)}`; for (let k = 0; k < 12; k++) { const x0 = k * w * 0.2, r1 = (5 + (k % 3) * 2) * u; d += `a${f2(r1)} ${f2(r1)} 0 0 1 ${f2(0.1 * w)} 0a${f2(r1 * 0.8)} ${f2(r1 * 0.8)} 0 0 1 ${f2(0.1 * w)} 0`; void x0; } P.shape(midS.L, 'path', { d: d + `V${f2(gy + 4 * u)}H0Z` }, INK.mid); }
  // the ground: a grass band over brick earth (a pattern that scrolls with the run)
  const pid = `fmGameBrick${UID}`;
  const pat = s('pattern', { id: pid, width: f2(12 * u), height: f2(8 * u), patternUnits: 'userSpaceOnUse' }, P.defs);
  s('rect', { width: f2(12 * u), height: f2(8 * u), fill: INK.earth }, pat);
  s('path', { d: `M0 ${f2(4 * u)}H${f2(12 * u)}M${f2(3 * u)} 0V${f2(4 * u)}M${f2(9 * u)} ${f2(4 * u)}V${f2(8 * u)}`, stroke: INK.seam, 'stroke-width': f2(0.45 * u), fill: 'none' }, pat);
  s('circle', { cx: f2(7 * u), cy: f2(1.8 * u), r: f2(0.55 * u), fill: INK.seam }, pat);
  const groundL = P.layer(root);
  P.shape(groundL, 'rect', { x: f2(-2 * u), y: f2(gy), width: f2(w + 4 * u), height: f2(hh - gy + 2 * u) }, `url(#${pid})`, 0);
  P.shape(groundL, 'rect', { x: f2(-2 * u), y: f2(gy), width: f2(w + 4 * u), height: f2(3.4 * u) }, INK.grass, 0);
  P.line(groundL, `M${f2(-2 * u)} ${f2(gy)}H${f2(w + 2 * u)}M${f2(-2 * u)} ${f2(gy + 3.4 * u)}H${f2(w + 2 * u)}`);
  // the pit: a dark mouth in the ground with two yellow eyes and a grin; its walls lined
  const pitL = P.layer(root);
  const pit = s('rect', { y: f2(gy - 0.3 * u), height: f2(hh - gy + 2 * u), fill: INK.pit }, pitL.f);
  const pitWalls = P.line(pitL, '', 0.6 * u);
  const pitFace = s('g', {}, root);
  const pitEyes = [0, 1].map(() => { const e = s('g', {}, pitFace); s('ellipse', { rx: f2(1.9 * u), ry: f2(1.5 * u), fill: YEL }, e); const pu = s('ellipse', { rx: f2(0.55 * u), ry: f2(1.2 * u), fill: INK.dark }, e); return { e, pu }; });
  const grin = s('path', { d: '', fill: '#FFFFFF', stroke: INK.dark, 'stroke-width': f2(0.3 * u), 'stroke-linejoin': 'round' }, pitFace);
  // the pit level's two floating platforms (grass on brick, like the ground)
  const platL = P.layer(root);
  const plat = ([pw, ph]) => { const sp = sprite(platL); P.shape(sp.L, 'rect', { x: f2(-pw / 2), y: 0, width: f2(pw), height: f2(ph), rx: f2(1.4 * u) }, `url(#${pid})`); P.shape(sp.L, 'rect', { x: f2(-pw / 2), y: 0, width: f2(pw), height: f2(3 * u), rx: f2(1.2 * u) }, INK.grass); return sp; };
  const platA = plat([LV.aW * w, 7 * u]), platB = plat([LV.bW * w, 6 * u]);
  // spikes, the ball, the cannon and its big ball (the delay beat)
  const thingsL = P.layer(root);
  const spikes = sprite(thingsL);
  { let d = ''; for (let k = -2; k < 2; k++) d += `M${f2(k * 3.4 * u)} 0l${f2(1.7 * u)} ${f2(-5.4 * u)}l${f2(1.7 * u)} ${f2(5.4 * u)}Z`; P.shape(spikes.L, 'path', { d }, '#FFFFFF'); }
  const ball = sprite(thingsL);
  P.shape(ball.L, 'circle', { r: f2(3.3 * u) }, BLUE);
  s('circle', { cx: f2(-1.1 * u), cy: f2(-1.1 * u), r: f2(0.9 * u), fill: '#FFFFFF', opacity: 0.8 }, ball.f);
  const cannon = sprite(thingsL);
  const barrel = s('g', {}, cannon.f), barrelL = s('g', {}, cannon.l);
  P.shape({ f: barrel, l: barrelL }, 'rect', { x: f2(-22 * u), y: f2(-9 * u), width: f2(22 * u), height: f2(12 * u), rx: f2(5 * u) }, BLUE);
  P.shape({ f: barrel, l: barrelL }, 'rect', { x: f2(-15 * u), y: f2(-9 * u), width: f2(3.2 * u), height: f2(12 * u) }, PINK, 0);
  P.shape(cannon.L, 'circle', { cx: 0, cy: f2(3 * u), r: f2(7 * u) }, '#8FA3E6');
  s('circle', { cx: 0, cy: f2(3 * u), r: f2(2.4 * u), fill: BLUE }, cannon.f);
  const fuse = s('path', { d: starD(3.2 * u, 1.3 * u, 5), fill: YEL, stroke: PINK, 'stroke-width': f2(0.4 * u) }, root);
  const bigBall = s('g', {}, root);
  for (let i = 0; i < 4; i++) s('rect', { x: f2(6 * u + i * 9 * u), y: f2(-1.5 * u + (i % 2) * 3 * u), width: f2(7 * u), height: f2(1.2 * u), rx: f2(0.6 * u), fill: '#FFFFFF', opacity: 0.9 }, bigBall);
  s('circle', { r: f2(9 * u), fill: BLUE, stroke: INK.dark, 'stroke-width': f2(0.6 * u) }, bigBall);
  s('circle', { cx: f2(-3 * u), cy: f2(-3 * u), r: f2(2.4 * u), fill: '#8FA3E6' }, bigBall);
  const flash = s('circle', { r: 1, fill: 'none', stroke: '#FFFFFF', 'stroke-width': f2(3 * u) }, root);
  // the goal: a yellow flag with a pink star
  const flagL = P.layer(root), flagS = sprite(flagL);
  P.shape(flagS.L, 'rect', { x: f2(-0.7 * u), y: f2(-26 * u), width: f2(1.4 * u), height: f2(26 * u), rx: f2(0.7 * u) }, '#FFFFFF');
  P.shape(flagS.L, 'circle', { cx: 0, cy: f2(-27 * u), r: f2(1.4 * u) }, YEL);
  const pennant = s('g', {}, flagS.f), pennantL = s('g', {}, flagS.l);
  P.shape({ f: pennant, l: pennantL }, 'path', { d: `M${f2(0.7 * u)} 0h${f2(11 * u)}l${f2(-3 * u)} ${f2(3.6 * u)} ${f2(3 * u)} ${f2(3.6 * u)}H${f2(0.7 * u)}Z` }, YEL);
  s('path', { d: starD(1.8 * u, 0.8 * u, 5), fill: PINK, transform: `translate(${f2(5 * u)} ${f2(3.6 * u)})` }, pennant);
  // the opening's giant gem on the far side of the mouth: a tall pink crystal glowing on the ground
  const bigGlow = s('circle', { r: f2(16 * u), fill: YEL, opacity: 0.5 }, root);
  const bigL = P.layer(root), bigGem = sprite(bigL);
  P.shape(bigGem.L, 'path', { d: `M0 ${f2(-24 * u)}L${f2(9 * u)} ${f2(-15 * u)}L${f2(6.5 * u)} 0H${f2(-6.5 * u)}L${f2(-9 * u)} ${f2(-15 * u)}Z` }, PINK, 0.7 * u);
  s('path', { d: `M${f2(-6.6 * u)} ${f2(-14 * u)}H${f2(-3.6 * u)}L${f2(-3 * u)} ${f2(-3 * u)}H${f2(-5 * u)}Z`, fill: '#FFFFFF', opacity: 0.85 }, bigGem.f);
  P.line(bigGem.L, `M${f2(-9 * u)} ${f2(-15 * u)}H${f2(9 * u)}M0 ${f2(-24 * u)}L${f2(-3 * u)} ${f2(-15 * u)}L${f2(-2.2 * u)} 0M0 ${f2(-24 * u)}L${f2(3 * u)} ${f2(-15 * u)}L${f2(2.2 * u)} 0`, 0.45 * u);
  // gems: pink, turning, twinkling
  const gemL = P.layer(root);
  const gemShape = L => {
    const sp = sprite(L);
    P.shape(sp.L, 'path', { d: `M0 ${f2(-3.4 * u)}L${f2(2.8 * u)} ${f2(-0.6 * u)}L0 ${f2(3.4 * u)}L${f2(-2.8 * u)} ${f2(-0.6 * u)}Z` }, PINK);
    s('path', { d: `M0 ${f2(-3.4 * u)}L${f2(-1.2 * u)} ${f2(-0.6 * u)}H${f2(1.2 * u)}Z`, fill: '#FFFFFF', opacity: 0.85 }, sp.f);
    P.line(sp.L, `M${f2(-2.8 * u)} ${f2(-0.6 * u)}H${f2(2.8 * u)}`, 0.35 * u);
    return sp;
  };
  const gems = Array.from({ length: 6 }, () => gemShape(gemL));
  const twinkles = gems.map(() => s('path', { d: starD(1.6 * u, 0.35 * u, 4), fill: '#FFFFFF', stroke: YEL, 'stroke-width': f2(0.3 * u) }, root));
  // the figures
  const figL = s('g', {}, root);
  const figs = {};
  for (const who of PLAYERS) figs[who] = figure(P, figL, PLAYER[who], u);
  // the burst's impact frame: the picture white for an instant, under the burst itself and the count
  const whiteout = s('rect', { width: w, height: hh, fill: '#FFFFFF' }, root);
  // the giant gem's burst: its shards and the gems it spills, over the figures
  const burstL = P.layer(root);
  const shards = Array.from({ length: 6 }, (_, k) => {
    const sp = sprite(burstL);
    P.shape(sp.L, 'path', { d: `M0 ${f2(-3.2 * u)}L${f2(2.8 * u)} ${f2(2.2 * u)}L${f2(-2.6 * u)} ${f2(1.6 * u)}Z` }, k % 2 ? PINK : '#FFC2E2', 0.4 * u);
    return sp;
  });
  const spill = Array.from({ length: 14 }, () => gemShape(burstL));
  // the landing dust, the gems' pops, the joins' rings, the bursts
  const fx = s('g', {}, root);
  const puffs = Array.from({ length: 12 }, () => s('circle', { r: 1, fill: '#FFFFFF', stroke: BLUE, 'stroke-width': f2(0.3 * u) }, fx));
  const pops = Array.from({ length: 4 }, () => { const g = s('g', {}, fx); for (let k = 0; k < 5; k++) s('path', { d: starD(1.5 * u, 0.5 * u, 4), fill: YEL, stroke: PINK, 'stroke-width': f2(0.25 * u), transform: `rotate(${k * 72}) translate(0 ${f2(-5 * u)})` }, g); return g; });
  const rings = PLAYERS.map(who => s('circle', { r: 1, fill: 'none', stroke: PLAYER[who], 'stroke-width': f2(1.2 * u) }, fx));
  const burst = confetti(s('g', {}, fx), u, 24, 5);
  const burst2 = confetti(s('g', {}, fx), u, 24, 9);
  const sweat = s('path', { d: `M0 0q${f2(1.6 * u)} ${f2(2.4 * u)} 0 ${f2(3.4 * u)}q${f2(-1.6 * u)} ${f2(-1 * u)} 0 ${f2(-3.4 * u)}Z`, fill: '#BFE8FF', stroke: BLUE, 'stroke-width': f2(0.25 * u) }, fx);
  // the highlight's numbers (+1 for each gem of the chain, the burst's bonus big), its speed lines and its ring
  const num = (parent, txt, size) => {
    const g = s('g', {}, parent);
    const a = { 'text-anchor': 'middle', 'font-family': F.ui, 'font-weight': 900, 'font-size': f2(size), text: txt };
    s('text', { ...a, x: f2(0.06 * size), y: f2(0.06 * size), fill: PINK }, g);
    s('text', { ...a, fill: YEL, stroke: BLUE, 'stroke-width': f2(0.13 * size), 'stroke-linejoin': 'round', 'paint-order': 'stroke' }, g);
    return g;
  };
  const plusOne = Array.from({ length: 6 }, () => num(fx, '+1', 5.6 * u));
  const plusBig = num(fx, `+${BONUS}`, 15 * u);
  const streaks = [0, 1, 2].map(() => s('path', { d: '', fill: 'none', stroke: BLUE, 'stroke-width': f2(0.7 * u), 'stroke-linecap': 'round' }, fx));
  const boom = s('circle', { r: 1, fill: 'none', stroke: PINK, 'stroke-width': f2(2 * u) }, fx);
  const pow = s('path', { d: starD(17 * u, 8 * u, 10), fill: YEL, stroke: BLUE, 'stroke-width': f2(0.8 * u), 'stroke-linejoin': 'round' }, fx);
  // the HUD: three hearts, the gem count (the film's type)
  const hud = s('g', {}, root);
  const HEART = `M0 ${f2(1.9 * u)}C${f2(-3.1 * u)} ${f2(-0.4 * u)} ${f2(-2.7 * u)} ${f2(-3.6 * u)} 0 ${f2(-2.1 * u)}C${f2(2.7 * u)} ${f2(-3.6 * u)} ${f2(3.1 * u)} ${f2(-0.4 * u)} 0 ${f2(1.9 * u)}Z`;
  const hearts = [0, 1, 2].map(i => {
    const g = s('g', { transform: `translate(${f2(6 * u + i * 6.6 * u)} ${f2(8 * u)})` }, hud);
    const fill = s('path', { d: HEART, fill: PINK, transform: `translate(${f2(0.4 * u)} ${f2(0.3 * u)})` }, g);
    s('path', { d: HEART, fill: 'none', stroke: BLUE, 'stroke-width': f2(0.55 * u), 'stroke-linejoin': 'round' }, g);
    return { g, fill };
  });
  const cnt = s('g', { transform: `translate(${f2(w - 5 * u)} ${f2(10.6 * u)})` }, hud);
  const cntGem = s('path', { d: `M0 ${f2(-2.9 * u)}L${f2(2.4 * u)} ${f2(-0.5 * u)}L0 ${f2(2.9 * u)}L${f2(-2.4 * u)} ${f2(-0.5 * u)}Z`, fill: PINK, stroke: BLUE, 'stroke-width': f2(0.45 * u) }, cnt);
  const tx = (fill, dx) => s('text', { x: f2(dx), y: f2(1.3 * u), 'text-anchor': 'end', 'font-family': F.ui, 'font-weight': 900, 'font-size': f2(7.4 * u), fill }, cnt);
  const cntShadow = tx('rgba(255,79,168,.85)', 0.45 * u), cntText = tx(BLUE, 0);

  // ------------------------------------------------------------ drawing helpers
  const show = (el, on) => { el.style.display = on ? '' : 'none'; };
  const setPit = (x0, x1) => {
    show(pit, true); show(pitFace, true); pitWalls.style.display = '';
    pit.setAttribute('x', f2(x0)); pit.setAttribute('width', f2(Math.max(0, x1 - x0)));
    pitWalls.setAttribute('d', `M${f2(x0)} ${f2(gy)}V${f2(hh + u)}M${f2(x1)} ${f2(gy)}V${f2(hh + u)}`);
  };
  const noPit = () => { show(pit, false); show(pitFace, false); pitWalls.style.display = 'none'; };
  /** The mouth's face between x0 and x1: its eyes watch (tx), blink, squint with joy when it has eaten (ate: 0..1). */
  const mouth = (t, x0, x1, tx, ate) => {
    const cx = (x0 + x1) / 2, ey = gy + 9 * u, half = Math.min(0.22 * (x1 - x0), 9 * u);
    const blink = ((t + 0.3) % 2.3) < 0.1 ? 0.15 : 1;
    pitEyes.forEach(({ e, pu }, i) => {
      const ex = cx + (i ? half : -half);
      e.setAttribute('transform', `translate(${f2(ex)} ${f2(ey)}) scale(1 ${f2(ate > 0 ? 0.35 : blink)})`);
      pu.setAttribute('cx', f2(clamp((tx - ex) / (8 * w), -1, 1) * 1.1 * u));
    });
    const gw = Math.min(0.36 * (x1 - x0), 15 * u), gy2 = ey + 5 * u, open = 1.6 * u + 3 * u * ate;
    let d = `M${f2(cx - gw)} ${f2(gy2)}`;
    for (let k = 0; k < 6; k++) d += `L${f2(cx - gw + (k + 0.5) * gw / 3)} ${f2(gy2 + (k % 2 ? 0 : open))}`;
    grin.setAttribute('d', d + `L${f2(cx + gw)} ${f2(gy2)}Q${f2(cx)} ${f2(gy2 + open * 2.4)} ${f2(cx - gw)} ${f2(gy2)}Z`);
  };
  const scenery = X => {
    clouds.set(`translate(${f2(-((X * 0.08) % (w * 1.0)))} 0)`);
    farS.set(`translate(${f2(-((X * 0.18) % (w * 0.8)))} 0)`);
    midS.set(`translate(${f2(-((X * 0.45) % (w * 0.6)))} 0)`);
    pat.setAttribute('patternTransform', `translate(${f2(-(X % (12 * u)))} 0)`);
  };
  const hideAll = () => {
    PLAYERS.forEach(k => figs[k].set({ show: false }));
    gems.forEach(g => g.set('', false)); twinkles.forEach(e => show(e, false));
    [spikes, ball, cannon, platA, platB].forEach(sp => sp.set('', false));
    show(fuse, false); show(bigBall, false); show(flash, false); show(sweat, false);
    puffs.forEach(p => show(p, false)); pops.forEach(p => show(p, false)); rings.forEach(r => show(r, false));
    burst(-9); burst2(-9);
    [bigGem, ...shards, ...spill].forEach(sp => sp.set('', false));
    [bigGlow, plusBig, boom, pow, whiteout, ...plusOne, ...streaks].forEach(e => show(e, false));
  };
  let nPuff = 0;
  /** The dust of a landing at (x, y) t0 seconds ago (three puffs). */
  const dust = (t, t0, x, y = gy) => {
    const q = (t - t0) / 0.34;
    if (q < 0 || q >= 1) return;
    for (let k = 0; k < 3 && nPuff < puffs.length; k++) {
      const p = puffs[nPuff++], side = [-1, 1, -0.4][k];
      show(p, true);
      p.setAttribute('cx', f2(x + side * (1.6 * u + 4.5 * u * E.out2(q))));
      p.setAttribute('cy', f2(y - 0.9 * u - (1 + 0.6 * k) * 1.2 * u * q));
      p.setAttribute('r', f2((0.9 + 1.6 * q) * u));
      p.setAttribute('opacity', f2(1 - q));
    }
  };
  let nPop = 0;
  const gemPop = (t, t0, x, y) => {
    const q = (t - t0) / 0.32;
    if (q < 0 || q >= 1 || nPop >= pops.length) return;
    const p = pops[nPop++];
    show(p, true);
    p.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) scale(${f2(0.5 + 1.3 * E.out3(q))}) rotate(${f2(q * 60)})`);
    p.setAttribute('opacity', f2(1 - q));
  };
  let nGem = 0;
  const gem = (t, x, y, ph = 0) => {
    if (nGem >= gems.length) return;
    const i = nGem++, k = Math.max(0.22, Math.abs(Math.cos(t * 3.2 + ph)));
    gems[i].set(`translate(${f2(x)} ${f2(y + 0.6 * u * Math.sin(t * 4 + ph))}) scale(${f2(k)} 1)`);
    const tw = ((t * 1.3 + ph) % 1.6) / 1.6, on = tw < 0.25;
    show(twinkles[i], on);
    if (on) twinkles[i].setAttribute('transform', `translate(${f2(x + 2.6 * u)} ${f2(y - 3 * u)}) scale(${f2(arc4(tw / 0.25))})`);
  };
  const flagAt = (t, x, tUp) => {
    flagS.set(`translate(${f2(x)} ${f2(gy)})`);
    const up = tUp == null || t < tUp ? 0 : E.out3(clamp((t - tUp) / 0.3));
    pennant.setAttribute('transform', `translate(0 ${f2(lerp(-8 * u, -26 * u, up))}) skewY(${f2(4 * Math.sin(t * 9))})`);
    pennantL.setAttribute('transform', pennant.getAttribute('transform'));
  };
  const runPh = x => (x / (9 * u)) * Math.PI;
  const hudSet = t => {
    const n = heartsAt(t);
    hearts.forEach((hrt, i) => {
      const lost = i >= n, tl = T.fall[2 - i] ?? -9;
      hrt.fill.style.display = lost ? 'none' : '';
      const pk = lost && t - tl < 0.3 && t >= tl ? 1 + 0.6 * (1 - (t - tl) / 0.3) : 1;
      hrt.g.setAttribute('transform', `translate(${f2(6 * u + i * 6.6 * u)} ${f2(8 * u)}) scale(${f2(pk)})`);
    });
    const v = gemsBy(t), txt = String(v);
    if (cntText.textContent !== txt) { cntText.textContent = txt; cntShadow.textContent = txt; }
    const last = GEM_TIMES.filter(g => g <= t).pop(), bumpK = last != null && t - last < 0.25 ? 1 + 0.35 * (1 - (t - last) / 0.25) : 1;
    // a burst's bonus swells the count while it rolls up
    const sm = LEAPS.filter(L => L.to <= t).pop(), bonusK = sm && t - sm.to < ROLL + 0.2 ? 1 + 0.8 * Math.sin(Math.PI * Math.min(1, (t - sm.to) / (ROLL + 0.2))) ** 0.5 : 1;
    cnt.setAttribute('transform', `translate(${f2(w - 5 * u)} ${f2(10.6 * u)}) scale(${f2(Math.max(bumpK, bonusK))})`);
    cntGem.setAttribute('transform', `translate(${f2(-(String(v).length * 4.4 + 3.4) * u)} ${f2(-2.4 * u)})`);
  };

  // ------------------------------------------------------------ the opening's highlight and the stop's
  // Launched from the near side, the hero climbs over the mouth through its chain of gems (+1 each), flips over the
  // top and dives onto the giant gem; on L.to the gem bursts (the impact frame white, a ring, its shards, the gems it
  // spills, +BONUS rolled onto the count) and the hero bounces off it onto the ground, hopping for joy on every beat.
  const H = { x0: 0.08 * w, xA: 0.54 * w, yA: gy - 46 * u, xC: BIG_GEM[0] * w, yC: BIG_GEM[1] * hh, top: gy - 24 * u, dive: 0.25, pit: [0.2 * w, 0.66 * w], off: 5 * u };
  /** The hero's feet on its way at t (before L.to): up through the chain on a slowing climb, then the dive. */
  const flight = (t, L) => {
    const tA = L.to - H.dive;
    if (t < tA) { const q = clamp((t - L.from) / (tA - L.from)); return [lerp(H.x0, H.xA, q), lerp(gy, H.yA, 1 - (1 - q) * (1 - q))]; }
    const q = clamp((t - tA) / H.dive);
    return [lerp(H.xA, H.xC, E.out2(q)), lerp(H.yA, H.top, E.in2(q))];
  };
  // the burst's pieces: [angle, speed in u a second, spin] (closed form under gravity)
  const SPILL = (() => { const R = rng(23); return spill.map(() => ({ a: (-168 + 156 * R()) * Math.PI / 180, v: 55 + 75 * R(), ph: 6 * R() })); })();
  const SHARD = [-150, -112, -68, -30, -132, -48].map((deg, k) => ({ a: deg * Math.PI / 180, v: 62 + 10 * k, spin: (k % 2 ? 1 : -1) * (480 + 80 * k) }));
  function hlMode(t, L) {
    scenery(0);
    setPit(...H.pit);
    flagS.set('', false);
    const tA = L.to - H.dive, after = t - L.to;
    const [hx, hy] = t < L.to ? flight(t, L) : [H.xC, gy];
    mouth(t, ...H.pit, hx, 0);
    // the chain: each gem where the hero's body passes on its beat, a +1 rising where it was taken
    L.coins.filter(tc => tc < L.to).forEach((tc, i) => {
      const [cx, cy] = flight(tc, L), gy2 = cy - 6.5 * u;
      if (t < tc) { gem(t, cx, gy2, i); return; }
      gemPop(t, tc, cx, gy2);
      const q = (t - tc) / 0.4, el = plusOne[i];
      if (q >= 1) return;
      show(el, true);
      el.setAttribute('transform', `translate(${f2(cx)} ${f2(gy2 - 5 * u - 7 * u * E.out2(q))}) scale(${f2(Math.min(1.15, 0.4 + 4 * q))})`);
      el.setAttribute('opacity', f2(1 - clamp((q - 0.6) / 0.4)));
    });
    const f = figs.tuan;
    if (t < L.to) {
      // the giant gem waits, glowing; it gives a little under the dive
      const pul = 1 + 0.04 * Math.sin(t * 9), sq = 1 - 0.15 * clamp((t - (L.to - 0.05)) / 0.05);
      bigGem.set(`translate(${f2(H.xC)} ${f2(gy)}) scale(${f2(pul / Math.sqrt(sq))} ${f2(pul * sq)})`);
      show(bigGlow, true);
      bigGlow.setAttribute('cx', f2(H.xC)); bigGlow.setAttribute('cy', f2(gy - 12 * u));
      bigGlow.setAttribute('r', f2((15 + 2 * Math.sin(t * 7)) * u)); bigGlow.setAttribute('opacity', f2(0.45 + 0.15 * Math.sin(t * 7)));
      // the hero: up through the chain leaning back, a flip over the top, the dive stretched, flat on the contact
      let r = -8, sy = 1.08;
      if (t >= tA - 0.2 && t < tA + 0.06) r = -8 + 368 * E.io2((t - (tA - 0.2)) / 0.26);
      else if (t >= tA + 0.06) { r = 360 + 28 * E.out2(clamp((t - tA - 0.06) / 0.1)); sy = 1.22; }
      if (t > L.to - 0.035) sy = 0.7;
      f.set({ x: hx, y: hy, pose: 'air', sy, r, look: 1 });
      // its speed lines, trailing
      if (t > L.from + 0.1) {
        const [px, py] = flight(t - 0.03, L), dx = hx - px, dy = hy - py, d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d;
        streaks.forEach((e, k) => {
          const o = (k - 1) * 2.6 * u, len = (6 + 3 * (k % 2)) * u, bx = hx - ux * 7 * u - uy * o, by = hy - 6.5 * u - uy * 7 * u + ux * o;
          show(e, true);
          e.setAttribute('d', `M${f2(bx)} ${f2(by)}l${f2(-ux * len)} ${f2(-uy * len)}`);
        });
      }
      return;
    }
    // the burst: the impact frame (white, a star where the gem was), the ring, the shards, the spilled gems, the bonus
    show(whiteout, after < 0.1);
    if (after < 0.1) whiteout.setAttribute('opacity', f2(0.95 * (1 - after / 0.1)));
    show(pow, after < 0.12);
    if (after < 0.12) {
      pow.setAttribute('transform', `translate(${f2(H.xC)} ${f2(H.yC)}) rotate(${f2(after * 150)}) scale(${f2(0.75 + 4 * after)})`);
      pow.setAttribute('opacity', f2(1 - clamp((after - 0.07) / 0.05)));
    }
    const rq = after / 0.35;
    if (rq < 1) {
      show(boom, true);
      boom.setAttribute('cx', f2(H.xC)); boom.setAttribute('cy', f2(H.yC)); boom.setAttribute('r', f2(6 * u + 85 * u * E.out3(rq)));
      boom.setAttribute('stroke-width', f2(0.4 * u + 3 * u * (1 - rq))); boom.setAttribute('opacity', f2(1 - rq * rq));
      show(flash, true);
      flash.setAttribute('cx', f2(H.xC)); flash.setAttribute('cy', f2(H.yC)); flash.setAttribute('r', f2(4 * u + 45 * u * E.out3(Math.min(1, rq * 1.4)))); flash.setAttribute('opacity', f2(1 - rq));
    }
    if (after < 0.7) SHARD.forEach((p, k) => { const d = 5 + p.v * after; shards[k].set(`translate(${f2(H.xC + Math.cos(p.a) * d * u)} ${f2(H.yC + (Math.sin(p.a) * d + 110 * after * after) * u)}) rotate(${f2(p.spin * after)}) scale(${f2(1 - 0.5 * after)})`); });
    if (after < 1) SPILL.forEach((p, k) => {
      spill[k].set(`translate(${f2(H.xC + Math.cos(p.a) * p.v * after * u)} ${f2(H.yC - 4 * u + (Math.sin(p.a) * p.v * after + 120 * after * after) * u)}) scale(${f2(Math.max(0.25, Math.abs(Math.cos(after * 14 + p.ph))))} 1)`);
    });
    const bq = after / 0.9;
    if (bq < 1) {
      show(plusBig, true);
      plusBig.setAttribute('transform', `translate(${f2(H.xC - 4 * u)} ${f2(H.yC - 20 * u - 8 * u * E.out2(bq))}) scale(${f2(spring(after, 0.4, 3.2))})`);
      plusBig.setAttribute('opacity', f2(1 - clamp((bq - 0.75) / 0.25)));
    }
    // the hero bounces off the burst onto the ground, then hops for joy on every beat
    const land = L.to + 0.34, x1 = H.xC + H.off;
    if (t < land) {
      const [x, y] = hop(t, L.to, land, [H.xC, H.top], [x1, gy], 10 * u);
      f.set({ x, y, pose: 'air', face: 'happy', sy: after < 0.05 ? 0.6 : 1.1, r: -24 * (1 - after / 0.34) });
    } else {
      const a2 = t - land, b = (a2 % 0.5) / 0.5, yb = a2 < 0.3 ? 0 : arc4(b) * 5 * u;
      f.set({ x: x1, y: gy - yb, pose: yb > 0.5 * u ? 'air' : 'idle', face: a2 < 1.6 ? 'happy' : 'dot', sy: (1 - ring(t, land, 0.3, 0.3, 3.4)) * (1 + 0.06 * arc4(b)) });
      dust(t, land, x1);
    }
  }

  // ------------------------------------------------------------ the run (a tile, the delay beat, the pop-out, the poster)
  function runMode(t) {
    const X = V * w * (t - stopped(t));
    scenery(X);
    const sx = te => HX + V * w * ((te - stopped(te)) - (t - stopped(t)));
    let pitOn = false;
    for (const te of GAPS) { const c = sx(te); if (c > -0.2 * w && c < 1.2 * w) { setPit(c - 0.09 * w, c + 0.09 * w); mouth(t, c - 0.09 * w, c + 0.09 * w, HX, 0); pitOn = true; } }
    if (!pitOn) noPit();
    for (const te of SPIKES) { const c = sx(te); spikes.set(`translate(${f2(c)} ${f2(gy)})`, c > -0.2 * w && c < 1.2 * w); }
    for (const tc of COINS) {
      const c = sx(tc);
      if (c < -0.1 * w || c > 1.15 * w) continue;
      if (t < tc) gem(t, c, gy - 19 * u, tc); else gemPop(t, tc, HX, gy - 19 * u);
    }
    // the hero's height: the sum of its hops; its landings
    const hopAt = tt => {
      let y = 0, land = null;
      for (const [t0, d, hgt] of JUMPS) { y = Math.max(y, arc4((tt - t0) / d) * hgt * u); if (tt >= t0 + d && tt - (t0 + d) < 0.34) land = t0 + d; }
      return [y, land];
    };
    const [yj, landT] = hopAt(t);
    const duck = Math.max(0, 1 - Math.abs(t - T.duck) / 0.22);
    // the delay beat's big cannon: in from the right, charges, stands, fires FIRE s before the shot; its big ball flies
    // at VB widths a second and passes over the hero's head on the shot, the instant 阿团's key (↓) has it duck
    const FIRE = 0.16, VB = 2.2, tFire = T.shot - FIRE;
    const cx = sx(T.charge) + (0.82 - 0.3) * w, onC = cx > -0.3 * w && cx < 1.3 * w;
    cannon.set(`translate(${f2(cx + (t >= tFire ? ring(t, tFire, 1, 0.3, 4) * 4 * u : 0))} ${f2(gy - 10 * u)})`, onC);
    if (onC) {
      const ch = clamp((t - T.charge) / 0.5), held = t >= T.still && t < tFire;
      const swell = t < tFire ? 1 + 0.35 * E.out3(ch) + (held ? 0 : 0.04 * Math.sin(t * 60) * ch) : 1 + 0.35 * (1 - E.out3(clamp((t - tFire) / 0.15)));
      barrel.setAttribute('transform', `scale(${f2(swell)})`); barrelL.setAttribute('transform', `scale(${f2(swell)})`);
      const fon = t >= T.charge && t < tFire;
      show(fuse, fon);
      if (fon) fuse.setAttribute('transform', `translate(${f2(cx + 4 * u)} ${f2(gy - 18 * u)}) scale(${f2(0.8 + 0.4 * Math.abs(Math.sin(t * 40)))})`);
    }
    const bq = (t - (T.duck - 0.6)) / 0.9;
    ball.set(`translate(${f2(lerp(1.1 * w, -0.1 * w, bq))} ${f2(gy - 9 * u)}) rotate(${f2(-bq * 720)})`, bq >= 0 && bq < 1);
    const fb = t - T.shot;
    show(bigBall, fb >= -FIRE && fb < 0.25);
    if (fb >= -FIRE && fb < 0.25) bigBall.setAttribute('transform', `translate(${f2(HX - fb * VB * w)} ${f2(gy - 23 * u)})`);
    show(flash, fb >= 0 && fb < 0.25);
    if (fb >= 0 && fb < 0.25) { flash.setAttribute('cx', f2(HX)); flash.setAttribute('cy', f2(gy - 18 * u)); flash.setAttribute('r', f2(6 * u + 60 * u * E.out3(fb / 0.25))); flash.setAttribute('opacity', f2(1 - fb / 0.25)); }
    // braced from the charge; flat on the press, held low while the ball passes, then up with a stretch
    const brace = t >= T.charge ? 0.12 * E.out3(clamp((t - T.charge) / 0.3)) : 0;
    const flat = fb < -0.05 || fb >= 0.12 ? 0 : fb < 0 ? E.out2((fb + 0.05) / 0.05) : 1;
    const squat = fb < 0.12 ? lerp(brace, 0.5, flat) : 0, up = fb >= 0.12 ? ring(t, T.shot + 0.12, 0.3, 0.3, 3.2) : 0;
    const air = yj > 0.5 * u, standing = t >= T.charge && t < T.homesOut;
    figs.tuan.set({ x: HX, y: gy - yj, pose: air ? 'air' : standing ? 'idle' : 'run', ph: runPh(X), look: flat > 0 ? -0.8 : 0.6, sy: (1 - 0.45 * duck - squat + up + (air ? 0.1 : 0)) * (landT != null ? 1 - ring(t, landT, 0.22, 0.35, 4) : 1), face: fb >= 0.12 && t < T.cheer + 0.4 ? 'happy' : 'dot' });
    if (landT != null) dust(t, landT, HX);
    // the poster: the three friends play too, running in a row behind the hero a figure apart, each hopping over the
    // same ground the hero hopped (its hops as late as the run takes to bring that ground to it)
    if (t >= B.poster) FRIENDS.forEach((who, i) => {
      const x = HX - (i + 1) * ROW * u, late = ((i + 1) * ROW * u) / (V * w), [y, land] = hopAt(t - late);
      const fl = y > 0.5 * u, l = land == null ? null : land + late;
      figs[who].set({ x, y: gy - y, pose: fl ? 'air' : 'run', ph: runPh(X) + 1.7 * (i + 1), sy: (fl ? 1.1 : 1) * (l != null ? 1 - ring(t, l, 0.22, 0.35, 4) : 1) });
      if (l != null) dust(t, l, x);
    });
    flagS.set('', false);
    burst(t, T.cheer, HX, gy - 14 * u);
    burst2(t, T.wow, HX, gy - 14 * u);
  }

  // ------------------------------------------------------------ the pit level
  const aX = LV.aX * w, aTop = gy - LV.aY * u, bTop = gy - LV.bY * u;
  const edge0 = LV.edge0 * w, edge1 = LV.edge1 * w;
  /** Where a place is for player who at time t (B slides). */
  const placeAt = (where, who, t) => {
    if (where === 'A') return [aX + SPOT[who] * w, aTop];
    if (where === 'B') return [bAt(t) * w + SPOT[who] * 0.6 * w, bTop];
    if (where === 'far') return [FAR[who] * w, gy];
    return [LV.flag * w + FLAGSPOT[who] * u, gy];
  };
  /**
   * A figure's state on the pit level from its presses [[t, where]] and its start x: hops of HOP seconds between
   * the places (riding B while it stands on it); a 'fall' press hops short of B and drops into the mouth, and the
   * figure stands again at its start 0.25 s after it is eaten. Returns the pose, and its last landing and fall.
   */
  function track(t, who, presses, x0) {
    let at = [x0, gy], on = 'start', land = null, eaten = null;
    for (const [t0, where] of presses) {
      if (t < t0) break;
      const from = on === 'B' ? [bAt(t0) * w + SPOT[who] * 0.6 * w, bTop] : at;
      if (where === 'fall') {
        // short of the next place: from the start into the gap before A, from A into the gap before B
        const gapX = on === 'start' ? (edge0 + aX - (LV.aW * w) / 2) / 2 : (aX + bAt(t0) * w) / 2 + 2 * u;
        const tEat = t0 + 0.4, pIn = [gapX, gy + 12 * u];
        if (t < tEat) { const [x, y] = hop(t, t0, tEat, from, pIn, 10 * u); return { x, y, pose: 'air', face: t > t0 + 0.2 ? 'x' : 'dot', r: 30 * (t - t0), land, eaten: null }; }
        eaten = tEat;
        if (t < tEat + 0.25) return { show: false, land, eaten };
        at = [x0, gy]; on = 'start'; land = tEat + 0.25; continue;
      }
      const to = placeAt(where, who, t0 + HOP);
      if (t < t0 + HOP) { const [x, y] = hop(t, t0, t0 + HOP, from, to, (where === 'flag' ? 6 : 9) * u); return { x, y, pose: 'air', sy: 1.12, land, eaten }; }
      at = to; on = where; land = t0 + HOP;
    }
    let [x, y] = at;
    if (on === 'B') x = bAt(t) * w + SPOT[who] * 0.6 * w;
    return { x, y, pose: 'idle', land, eaten, on };
  }
  /** The pit level's frame: the platforms, the mouth, the flag; returns the mouth's span. */
  function level(t, flagUp) {
    scenery(0);
    clouds.set(`translate(${f2(-((t * 0.012 * w) % w))} 0)`);
    setPit(edge0, edge1);
    platA.set(`translate(${f2(aX)} ${f2(aTop)})`);
    platB.set(`translate(${f2(bAt(t) * w)} ${f2(bTop)})`);
    flagAt(t, LV.flag * w, flagUp);
  }
  const HELP_RUN = [[HELP_HOPS[0], 'A'], [HELP_HOPS[1], 'B'], [HELP_HOPS[2], 'far']];
  const START_HELP = 0.2;
  /** The top of each of her hops: [x, the body's middle there]. */
  const helpGems = HELP_RUN.map(([t0, where], i) => {
    const from = i === 0 ? [START_HELP * w, gy] : i === 1 ? placeAt('A', 'tuan', t0) : [bAt(t0) * w + SPOT.tuan * 0.6 * w, bTop];
    const to = placeAt(where, 'tuan', t0 + HOP);
    return [(from[0] + to[0]) / 2, Math.min(from[1], to[1]) - 9 * u - 6.5 * u];
  });
  function pitMode(t) {
    const [f1, f2t] = T.fall;
    const hx = LV.flag * w;
    level(t, T.cleared);
    const hero = figs.tuan;
    let st, ate = 0;
    // two tries that hop short of A and drop into the mouth
    // (the second try starts where he stands again after the first, a step from the edge)
    const tryAt = (t0, xs, tF) => {
      const tJ = tF - 0.3, xe = edge0 - 3 * u, pIn = [edge0 + 0.05 * w, gy + 12 * u];
      if (t < t0) return { x: xs, y: gy, pose: 'idle' };
      if (t < tJ) { const x = lerp(xs, xe, E.io2((t - t0) / (tJ - t0))); return { x, y: gy, pose: 'run', ph: runPh(x) }; }
      const [x, y] = hop(t, tJ, tF, [xe, gy], pIn, 6 * u);
      return { x, y, pose: 'air', face: t > tJ + 0.15 ? 'x' : 'dot', r: 40 * (t - tJ) };
    };
    if (t < f1) st = tryAt(f1 - 0.6, 0.1 * w, f1);
    else if (t < f1 + 0.1) st = { show: false };
    else if (t < f2t) st = tryAt(f1 + 0.1, 0.22 * w, f2t);
    else if (t < f2t + 0.14) st = { show: false };
    else if (t < HELP_HOPS[0]) {
      // stuck at the start, looking down at the mouth, shaking a little
      st = { x: 0.2 * w + 0.4 * u * Math.sin(t * 40) * (t < f2t + 0.5 ? 1 : 0.3), y: gy, pose: 'idle', look: 1 };
      show(sweat, true);
      sweat.setAttribute('transform', `translate(${f2(0.2 * w + 6 * u)} ${f2(gy - 15 * u + ((t * 2) % 1) * 3 * u)})`);
    } else {
      // 阿点's clean run: three hops, then on to the flag
      const tr = track(t, 'tuan', HELP_RUN, START_HELP * w);
      st = tr;
      const tFar = HELP_HOPS[2] + HOP;
      if (t >= tFar) {
        const q = clamp((t - tFar) / (T.cleared - tFar)), x = lerp(FAR.tuan * w, hx + FLAGSPOT.tuan * u, E.io2(q));
        st = { x, y: gy, pose: q < 1 ? 'run' : 'idle', ph: runPh(x), face: t >= T.cleared ? 'happy' : 'dot' };
        if (t >= T.cleared + 0.3) { const b = ((t - T.cleared - 0.3) % 0.5) / 0.5; st.y = gy - arc4(b) * 4 * u; st.pose = arc4(b) > 0.2 ? 'air' : 'idle'; }
      }
      if (tr.land != null && t < tFar + 0.34) dust(t, tr.land, tr.x, tr.y);
    }
    // the three gems over the pit, each at the top of one of her hops (where the hero's body passes at mid-hop)
    helpGems.forEach(([gx, gy2], i) => {
      const tc = HELP_HOPS[i] + HOP / 2;
      if (t < tc) gem(t, gx, gy2, i); else gemPop(t, tc, gx, gy2);
    });
    for (const tf of T.fall) if (t >= tf && t < tf + 0.5) ate = 1 - (t - tf) / 0.5;
    mouth(t, edge0, edge1, st.x ?? 0.2 * w, ate);
    hero.set(st);
    burst(t, T.cleared, hx, gy - 22 * u);
  }
  function partyMode(t) {
    level(t, T.summit);
    let ate = 0;
    for (const who of PLAYERS) {
      const j = JOIN[who], f = figs[who];
      if (t < j) { f.set({ show: false }); continue; }
      const x0 = START[who] * w;
      let st;
      if (t < j + 0.3) {
        // the hand arrives: the figure drops in from the top, its colour ringing out where it lands
        const q = (t - j) / 0.3;
        st = { x: x0, y: lerp(-14 * u, gy, E.in2(q)), pose: 'air', sy: 1.15 };
      } else {
        st = track(t, who, HOPS[who], x0);
        if (st.show === false) { f.set(st); continue; }
        if (st.land != null) dust(t, st.land, st.x, st.y);
        if (st.eaten != null && t - st.eaten < 0.5) ate = Math.max(ate, 1 - (t - st.eaten) / 0.5);
        if (who === 'tuan' && t >= T.summit) { st.face = 'happy'; const b = ((t - T.summit) % 0.5) / 0.5; if (t >= T.summit + 0.3) { st.y -= arc4(b) * 4 * u; } }
        else if (st.pose === 'idle') st.look = 1;
        const landK = st.land != null ? 1 - ring(t, st.land, 0.24, 0.35, 4) : 1;
        st.sy = (st.sy ?? 1) * (t < j + 0.6 ? 1 - ring(t, j + 0.3, 0.3, 0.35, 4) : landK);
      }
      f.set(st);
      if (t >= j + 0.3 && t < j + 0.3 + 0.4) dust(t, j + 0.3, x0);
      const rq = (t - (j + 0.3)) / 0.45, rg = rings[PLAYERS.indexOf(who)];
      show(rg, rq >= 0 && rq < 1);
      if (rq >= 0 && rq < 1) { rg.setAttribute('cx', f2(x0)); rg.setAttribute('cy', f2(gy - 6 * u)); rg.setAttribute('r', f2(4 * u + 12 * u * E.out3(rq))); rg.setAttribute('opacity', f2(1 - rq)); }
    }
    mouth(t, edge0, edge1, 0.5 * w, ate);
    burst(t, T.summit, LV.flag * w, gy - 22 * u);
  }

  return {
    /** Draws film time t; bt is the time the line boils by (a frozen picture still boils). */
    set(t, bt = t) {
      hideAll();
      nPuff = 0; nPop = 0; nGem = 0;
      P.step(bt);
      const L = t >= B.stop && t < B.poster ? LEAPS[1] : t < T.shareClick ? LEAPS[0] : null;
      if (L) hlMode(t, L);
      else if (t >= T.fall[0] - 0.65 && t < B.party - 0.15) pitMode(t);
      else if (t >= B.party - 0.15 && t < B.popout) partyMode(t);
      else runMode(t);
      hudSet(t);
    },
  };
}

function starD(r1, r2, n) {
  let d = '';
  for (let i = 0; i < n * 2; i++) { const a = (i * Math.PI) / n - Math.PI / 2, r = i % 2 ? r2 : r1; d += (i ? 'L' : 'M') + f2(Math.cos(a) * r) + ' ' + f2(Math.sin(a) * r); }
  return d + 'Z';
}
/** n paper bits in the film's inks bursting from (x, y) at t0 (closed form); call (t, t0, x, y), or (-9) to hide. */
function confetti(g, u, n, seed) {
  const R = rng(seed), COL = [PINK, YEL, BLUE, '#4FCB7E', '#FF8A4C'];
  const parts = Array.from({ length: n }, (_, i) => ({ a: -Math.PI / 2 + (R() - 0.5) * 2.6, v: 40 + R() * 50, w: (R() - 0.5) * 900, c: COL[i % COL.length], k: 0.7 + R() * 0.6 }));
  const els = parts.map(p => s('rect', { x: f2(-1.2 * u), y: f2(-0.7 * u), width: f2(2.4 * u * p.k), height: f2(1.4 * u), fill: p.c }, g));
  return (t, t0 = 0, x = 0, y = 0) => {
    const tau = t - t0, on = tau >= 0 && tau < 1.6;
    g.style.display = on ? '' : 'none';
    if (!on) return;
    parts.forEach((p, i) => {
      const d = (1 - Math.exp(-3 * tau)) / 3;
      els[i].setAttribute('transform', `translate(${f2(x + Math.cos(p.a) * p.v * u * d)} ${f2(y + Math.sin(p.a) * p.v * u * d + 30 * u * tau * tau)}) rotate(${f2(p.w * tau)})`);
      els[i].setAttribute('opacity', f2(1 - clamp((tau - 1.1) / 0.5)));
    });
  };
}
