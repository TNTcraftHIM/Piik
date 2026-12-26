// F-main · 阿团's shooter as a round anyone who plays these games knows: the last one standing against five, the charge
// planted and counting, the score level, a knife out for the run, a power cast, one head after another. games.js runs the
// game (the hall, the robots, the rifle, the hits, the feed, the emblem); here are the round's own things: the charge and
// the crystal wall on the floor, the knife and the casting hand in front of him, the score bar, the map and the loadout.
// All of it drawn as our own; no name, mark or figure of an existing game. Units: 100 to the picture's height.
// Every frame a pure function of film time (engine/ENGINE.md).
import { s } from '../../engine/core.js';
import { clamp, lerp, E, spring } from '../S-kit/kit.js';
import { PAWN } from '../S-kit/ui.js';
import { sprite } from './pics.js';
import { T, BEAT, EIGHTH, KILLS, KILL_STREAKS } from './story.js';
import { PAPER, BLUE, YEL, F } from './look.js';
import { f2, show, bump, starD, poly, gameWord } from './gamekit.js';

export const TEAL = '#35C7B7', CORAL = '#FF5A5F', PLATE = '#2A2F5E';
const HELM = '#FF6B4A', BOT = '#DDE4F7', SLEEVE = '#2B9A5E', CUFF = '#E9F7EE';

// ====================================================================================== the round's clock
/** The run with the knife out (s): after the live streak's first kill, over in time for the second one's robot. */
export const RUN = [KILLS[5] + 0.42, KILLS[6] - 0.92];
/** From when he idles, turning the knife over in his hand, the round won. */
const IDLE = T.fifth + 1.2;
/** The cast before the live streak's third kill: the hand up, the throw, the wall up; the wall down after the fourth. */
export const CAST = { at: KILLS[7] - 1.36, thrown: KILLS[7] - 1.0, up: KILLS[7] - 0.86, down: KILLS[8] + 0.35 };
/** The knife's share of the view at t (0 the rifle, 1 the knife). */
export const knifeK = t => Math.max(Math.min(clamp((t - RUN[0] + 0.1) / 0.14), 1 - clamp((t - RUN[1]) / 0.14)), clamp((t - IDLE) / 0.18));
/**
 * The run, as the view moves: k, how near the scene has come (about the doorway); dark, how deep he is in the arch; the
 * step's bob. Through the arch and out into the site.
 */
export function runAt(t) {
  const q = clamp((t - RUN[0]) / (RUN[1] - RUN[0]));
  if (q <= 0 || q >= 1) return { k: 1, dark: 0, bob: 0, on: 0 };
  const inQ = clamp(q / 0.62), outQ = clamp((q - 0.62) / 0.38), on = Math.min(clamp(q / 0.08), clamp((1 - q) / 0.12));
  return { k: q < 0.62 ? 1 + 5.2 * E.in2(inQ) : lerp(0.88, 1, E.out2(outQ)), dark: q < 0.62 ? clamp((inQ - 0.72) / 0.28) : 1 - clamp(outQ / 0.45), bob: Math.abs(Math.sin(((t - RUN[0]) / EIGHTH) * Math.PI)) * on, on };
}
/** The round running at t: 0 the opening's, 1 the live one; its last kill; whether that has landed. */
const roundAt = t => { const i = t >= KILL_STREAKS[1] ? 1 : 0, end = i ? T.fifth : T.payoff; return { i, end, won: t >= end }; };
/** The charge's seconds left: the last kill lands on its last second. */
const secondsLeft = t => { const { end } = roundAt(t); return Math.max(1, Math.ceil(end - t - 1e-6)); };
/** The charge's beep: on the beats, on the eighths over the last two seconds (1 as it sounds, falling). */
const beep = t => { const { end, won } = roundAt(t), step = end - t < 2 ? EIGHTH : BEAT; return won ? 0 : 1 - clamp((((t % step) + step) % step) / (step * 0.7)); };

// ====================================================================================== on the floor
/** The planted charge, its feet at 0 0, 12 units tall: three fins, a dark body, a core that lights with the beep. */
export function charge(P, L) {
  const sp = sprite(L), g = sp.L;
  const glow = s('circle', { cy: -8, r: 11, fill: CORAL, opacity: 0 }, g.f);
  s('ellipse', { cy: 0.2, rx: 6.4, ry: 1.4, fill: '#1B1D3A', opacity: 0.28 }, g.f);
  for (const d of ['M-2 -6L-6.4 0H-3.4L-1 -3.4Z', 'M2 -6L6.4 0H3.4L1 -3.4Z', 'M-1.2 -4H1.2V0.8H-1.2Z']) P.shape(g, 'path', { d }, '#8E97C8');
  P.shape(g, 'path', { d: 'M-3.6 -4.4L-4.4 -10.6L-2.4 -15.4H2.4L4.4 -10.6L3.6 -4.4Z' }, '#3A3F68');
  P.shape(g, 'path', { d: 'M0 -13.4L2.4 -9.6L0 -5.8L-2.4 -9.6Z' }, CORAL, P.lw * 0.8);
  const hot = s('path', { d: 'M0 -12.2L1.6 -9.6L0 -7L-1.6 -9.6Z', fill: PAPER, opacity: 0 }, g.l);
  const ring = s('ellipse', { cy: 0, fill: 'none', stroke: CORAL, 'stroke-width': 0.7 }, g.f);
  return { set(t, x, y, k) {
    const b = beep(t), won = roundAt(t).won;
    sp.set(`translate(${f2(x)} ${f2(y)}) scale(${f2(k)})`);
    glow.setAttribute('opacity', f2(0.42 * b)); hot.setAttribute('opacity', f2(b));
    show(ring, !won); if (!won) { ring.setAttribute('rx', f2(6 + 10 * (1 - b))); ring.setAttribute('ry', f2(1.5 + 2.4 * (1 - b))); ring.setAttribute('opacity', f2(b)); }
  } };
}
/** The wall of crystals across the hall, its foot at y: five, each rising a little after the last, the robots' heads over it. */
const CRYSTALS = [[-31, 17, 19], [-16.5, 16, 24], [-1, 17, 21], [15, 16, 25], [30, 17, 18]];
export function wall(P, parent, small) {
  const L = P.layer(parent, true), clip = P.clip(c => s('rect', { x: -400, y: -100, width: 1200, height: 184 }, c));
  L.g.setAttribute('clip-path', clip);
  const stones = CRYSTALS.map(([x, w, h], i) => {
    const sp = sprite(L), a = -w / 2, b = w / 2, m = a + w * (i % 2 ? 0.62 : 0.36);
    P.shape(sp.L, 'path', { d: `M${f2(a)} 4L${f2(a + 1.4)} ${f2(-h + 5)}L${f2(m)} ${-h}L${f2(b - 1.6)} ${f2(-h + 7)}L${f2(b)} 4Z` }, '#7FE6DC');
    s('path', { d: `M${f2(a)} 4L${f2(a + 1.4)} ${f2(-h + 5)}L${f2(m)} ${-h}L${f2(m - 1)} 4Z`, fill: '#C9FBF4', opacity: 0.85 }, sp.L.f);
    P.line(sp.L, `M${f2(m)} ${-h}L${f2(m - 1)} 4M${f2(m - 0.4)} ${f2(-h * 0.55)}L${f2(b - 0.8)} ${f2(-h * 0.36)}`, P.lw * 0.7);
    s('path', { d: `M${f2(a + 3.4)} ${f2(-h * 0.7)}l1.4 ${f2(h * 0.26)}`, stroke: PAPER, 'stroke-width': 1.2, 'stroke-linecap': 'round', fill: 'none' }, sp.L.f);
    return { sp, x, h };
  });
  const rubble = sprite(P.layer(parent, true));
  s('ellipse', { rx: 42, ry: 2.6, cy: 3.4, fill: '#1B1D3A', opacity: 0.2 }, rubble.L.f);
  for (const [x, w] of [[-38, 6], [-29, 8], [-19, 7], [-8, 8], [3, 6], [12, 8], [22, 7], [32, 8], [39, 5]]) P.shape(rubble.L, 'path', { d: `M${x - w / 2} 4.6L${f2(x - w * 0.3)} ${f2(1.4 - w * 0.16)}L${f2(x + w * 0.12)} ${f2(-0.4 - w * 0.2)}L${f2(x + w * 0.42)} 1.8L${x + w / 2} 4.6Z` }, x % 2 ? '#C9FBF4' : '#7FE6DC', P.lw * 0.8);
  const glints = small ? [] : CRYSTALS.map(() => s('path', { d: starD(2.1, 0.6, 4), fill: PAPER, stroke: BLUE, 'stroke-width': 0.3 }, L.f));
  return { set(t, cx, y, k) {
    const on = t >= CAST.up && t < CAST.down + 0.4;
    show(L.g, on);
    const heap = Math.min(E.out2(clamp((t - CAST.up) / 0.16)), 1 - E.in2(clamp((t - CAST.down - 0.18) / 0.22)));
    rubble.set(`translate(${f2(cx)} ${f2(y)}) scale(${f2(k)} ${f2(k * heap)})`, on);
    if (!on) return;
    stones.forEach(({ sp, x, h }, i) => {
      const up = spring(t - CAST.up - 0.045 * i, 0.55, 3.6), off = E.in2(clamp((t - CAST.down - 0.03 * i) / 0.26)), v = clamp(up, 0, 1.12) * (1 - off);
      sp.set(`translate(${f2(cx + x * k)} ${f2(y + (h + 6) * k * (1 - v))}) scale(${f2(k)})`);
      const g = glints[i]; if (g) { const q = ((t * 0.9 + i * 0.37) % 1); g.setAttribute('transform', `translate(${f2(cx + (x + 3) * k)} ${f2(y - (h - 7) * k * v)}) rotate(${f2(90 * q)}) scale(${f2(Math.sin(Math.PI * q) * v)})`); }
    });
  } };
}

// ====================================================================================== his hands
/** The knife in his right hand (from the picture's lower right corner, scaled with its width) and his left arm as he runs. */
export function knife(P, parent) {
  // (a layer each, so that no sleeve's line shows through a hand)
  const [arm, blade, fist, left, palm] = Array.from({ length: 5 }, () => sprite(P.layer(parent, true)));
  // his hand is at 0 0; the blade is a short curved one with a ring at the handle's end that it turns about
  P.shape(arm.L, 'path', { d: 'M-6.4 4Q-2 -3.4 5.6 0.6L30 44H-2Z' }, SLEEVE);
  s('path', { d: 'M-6.2 4.6Q-1.8 -2.8 5.8 1.2', fill: 'none', stroke: CUFF, 'stroke-width': 1.8, 'stroke-linecap': 'round' }, arm.L.f);
  s('circle', { r: 3, cy: 6.6, fill: 'none', stroke: BLUE, 'stroke-width': 2.6 }, blade.L.l); s('circle', { r: 3, cy: 6.6, fill: 'none', stroke: TEAL, 'stroke-width': 1.3 }, blade.L.l);
  P.shape(blade.L, 'path', { d: 'M-2.2 4.4L-2.6 -7H2.8L2.4 4.4Z' }, '#3A3F68');
  P.shape(blade.L, 'path', { d: 'M-4 -7H4.2V-9.2H-4Z' }, YEL);
  P.shape(blade.L, 'path', { d: 'M-2.8 -9.2C-3.6 -17 -7 -23 -13.4 -28C-3 -27.6 3.6 -19.6 3.4 -9.2Z' }, '#E8F4FF');
  s('path', { d: 'M0.6 -10.6C0.2 -17.4 -3 -22.6 -7.6 -25.4', fill: 'none', stroke: TEAL, 'stroke-width': 1.2, 'stroke-linecap': 'round' }, blade.L.f);
  P.shape(fist.L, 'ellipse', { rx: 5.6, ry: 4.9, transform: 'rotate(-24)' }, PAWN.tuan);
  P.shape(left.L, 'path', { d: 'M6 4Q1.4 -3.4 -6 0.6L-26 40H6Z' }, SLEEVE);
  s('path', { d: 'M6.2 4.4Q1.6 -2.8 -5.8 1.2', fill: 'none', stroke: CUFF, 'stroke-width': 1.8, 'stroke-linecap': 'round' }, left.L.f);
  P.shape(palm.L, 'ellipse', { rx: 5.2, ry: 4.7, transform: 'rotate(20)' }, PAWN.tuan);
  return { set(t, W, vk) {
    const q = knifeK(t), on = q > 0.01, run = runAt(t), step = Math.sin(((t - RUN[0]) / EIGHTH) * Math.PI) * run.on;
    // a turn round the finger as it comes out, and now and then while he waits
    const since = t >= IDLE ? (t - IDLE) % (4 * BEAT) : t - RUN[0] + 0.1, turn = 720 * E.io2(clamp((since - 0.04) / 0.5));
    const x = W - (34 + 3 * step) * vk, y = 100 - (23 - 4 * Math.abs(step) - 1.2 * Math.sin(t * 2.2)) * vk + 46 * (1 - E.out2(q)) * vk;
    arm.set(`translate(${f2(x)} ${f2(y)}) scale(${f2(vk)})`, on); fist.set(`translate(${f2(x)} ${f2(y)}) scale(${f2(vk)})`, on);
    blade.set(`translate(${f2(x)} ${f2(y)}) scale(${f2(vk)}) rotate(${f2(-14 + 8 * step - turn)} 0 ${turn > 0 && turn < 720 ? 6.6 : 0})`, on);
    for (const part of [left, palm]) part.set(`translate(${f2(W * 0.2)} ${f2(100 - (8 + 9 * -step) * vk + 30 * (1 - run.on) * vk)}) scale(${f2(vk)})`, run.on > 0.01);
  } };
}
/** His left hand casting: up with the light in the palm, the throw; the light's flight to the wall's foot. */
export function caster(P, parent) {
  const sleeve = sprite(P.layer(parent, true)), g = sprite(P.layer(parent, true)), orb = s('g', {}, parent);
  P.shape(sleeve.L, 'path', { d: 'M6.4 4Q1.4 -4 -6 0L-20 44H8Z' }, SLEEVE);
  s('path', { d: 'M6.4 4.4Q1.6 -3.4 -5.8 0.6', fill: 'none', stroke: CUFF, 'stroke-width': 1.9, 'stroke-linecap': 'round' }, sleeve.L.f);
  P.shape(g.L, 'ellipse', { cy: -2.6, rx: 6.4, ry: 5.8 }, PAWN.tuan);
  s('circle', { r: 9.6, fill: '#7FE6DC', opacity: 0.4 }, orb); s('path', { d: starD(8, 4.2, 6), fill: '#C9FBF4', stroke: BLUE, 'stroke-width': 0.7, 'stroke-linejoin': 'round' }, orb); s('circle', { r: 2.8, fill: PAPER }, orb);
  const ring = s('ellipse', { rx: 13, ry: 4, fill: 'none', stroke: '#7FE6DC', 'stroke-width': 1.1 }, orb);
  return { set(t, W, vk, cx, footY) {
    const inQ = E.out3(clamp((t - CAST.at) / 0.18)), outQ = E.in2(clamp((t - CAST.thrown - 0.1) / 0.22)), push = bump(t, CAST.thrown - 0.06, 0.24);
    const on = t >= CAST.at && outQ < 1, hx = W * 0.27 + 6 * push, hy = 100 - (30 * inQ + 8 * push) * vk + 60 * outQ * vk + 14 * (1 - inQ) * vk;
    for (const part of [sleeve, g]) part.set(`translate(${f2(hx)} ${f2(hy)}) scale(${f2(vk * (0.92 + 0.12 * push))}) rotate(${f2(-8 + 14 * push)})`, on);
    const fly = E.in2(clamp((t - CAST.thrown) / (CAST.up - CAST.thrown))), lit = t >= CAST.at + 0.08 && t < CAST.up + 0.02;
    show(orb, lit);
    if (lit) {
      const x = lerp(hx, cx, fly), y = lerp(hy - 13 * vk, footY, fly) - 16 * vk * 4 * fly * (1 - fly), k = vk * E.out2(clamp((t - CAST.at - 0.08) / 0.16)) * lerp(1, 0.6, fly);
      orb.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) scale(${f2(k)}) rotate(${f2(t * 220)})`); ring.setAttribute('transform', `rotate(${f2(-t * 220 - 14)})`);
    }
  } };
}

// ====================================================================================== the HUD
/** The score bar's parts (picture units): a portrait's side and step, the score box, the middle, its top. */
const BAR = { cell: 6.6, step: 7.5, score: 9.4, mid: 12, top: 1.8 };
/** Rounds won by him and by them, before and after each round's last kill. */
const SCORE = [[11, 12], [12, 12], [13, 12]];
/** A power's mark: a crystal, a gust, a flash, a star. */
const POWERS = ['M0 -1.9L1.5 -0.4L0.8 1.8H-0.8L-1.5 -0.4Z', 'M-1.8 0.9Q-0.6 -1.6 0.4 0T1.8 -0.7', 'M0.5 -1.9L-1.3 0.4H0L-0.5 1.9L1.3 -0.4H0Z', starD(1.9, 0.8)];
/**
 * The round at a glance, in `hud` (picture units): five a side round the score and the charge's count, his four down and
 * the robots going down one by one; with `detail`, the map at the top left and the loadout at the foot. inset: how far
 * down the top edge starts (his own laptop fills the opening's frame, which cuts the picture's top).
 */
export function roundHud(P, hud, W, { inset = 0, detail = true } = {}) {
  const cx = W / 2, k = clamp(W / 160, 0.5, 1), g = s('g', { transform: `translate(${f2(cx)} ${f2(BAR.top + inset)}) scale(${f2(k)})` }, hud);
  const half = BAR.mid / 2, side = half + BAR.score;
  const cell = (sd, i) => {
    const x = sd * (side + 0.9 + i * BAR.step) + (sd < 0 ? -BAR.cell : 0), c = s('g', { transform: `translate(${f2(x)} 0)` }, g);
    const bg = s('rect', { width: BAR.cell, height: BAR.cell, rx: 1.5, fill: sd < 0 ? TEAL : CORAL, stroke: PAPER, 'stroke-width': 0.8 }, c), m = s('g', { transform: `translate(${BAR.cell / 2} ${BAR.cell / 2})` }, c);
    if (sd < 0) {
      s('path', { d: 'M-2.6 3.2Q-2.6 0.9 0 0.9T2.6 3.2Z', fill: i ? '#9AA2C8' : PAWN.tuan }, m); s('circle', { cy: -0.7, r: 2, fill: i ? '#9AA2C8' : PAWN.tuan, stroke: PLATE, 'stroke-width': 0.35 }, m);
      if (!i) for (const e of [-0.7, 0.7]) s('circle', { cx: e, cy: -0.7, r: 0.36, fill: PLATE }, m);
    } else {
      s('rect', { x: -2, y: -1, width: 4, height: 3.3, rx: 1, fill: BOT }, m); s('rect', { x: -1.5, y: -0.3, width: 3, height: 1.3, rx: 0.6, fill: PLATE }, m);
      s('path', { d: 'M-2.6 -0.8C-2.6 -2.5 -1.5 -3 0 -3C1.5 -3 2.6 -2.5 2.6 -0.8Z', fill: HELM }, m);
    }
    const out = s('g', {}, c); s('rect', { width: BAR.cell, height: BAR.cell, rx: 1.5, fill: PLATE, opacity: 0.78 }, out); s('path', { d: 'M1.9 1.9l2.8 2.8m0 -2.8l-2.8 2.8', stroke: PAPER, 'stroke-width': 0.8, 'stroke-linecap': 'round', opacity: 0.75 }, out);
    return { c, out, x };
  };
  const mine = [0, 1, 2, 3, 4].map(i => cell(-1, i)), robots = [0, 1, 2, 3, 4].map(i => cell(1, i));
  mine.forEach((m, i) => show(m.out, i > 0));
  const scores = [-1, 1].map(sd => {
    s('path', { d: poly(sd < 0 ? [[-side, 0], [-half, 0], [-half, 8.4], [-side + 1.4, 8.4]] : [[half, 0], [side, 0], [side - 1.4, 8.4], [half, 8.4]]), fill: PLATE, stroke: PAPER, 'stroke-width': 0.8, 'stroke-linejoin': 'round' }, g);
    return Object.fromEntries([...new Set(SCORE.map(r => r[sd < 0 ? 0 : 1]))].map(n => { const w = gameWord(g, String(n), 6, { font: F.brand, fill: sd < 0 ? '#7FE6DC' : '#FF9C9F', edge: PLATE }); return [n, w]; }));
  });
  // the middle: the charge's mark, its glow with the beep, the seconds under it; a tick once the round is won
  const plate = s('path', { d: poly([[-half, -0.6], [half, -0.6], [half, 9.2], [0, 13.2], [-half, 9.2]]), stroke: PAPER, 'stroke-width': 0.9, 'stroke-linejoin': 'round' }, g);
  const mark = s('g', {}, g), won = s('path', { d: 'M-2.8 5L-0.8 7.2L3 2.4', fill: 'none', stroke: PAPER, 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
  s('path', { d: 'M-1.5 0.9H1.5L2.4 3.2L1.8 6H-1.8L-2.4 3.2ZM-1.6 5L-3.2 7.2H-1.8L-0.6 5.8ZM1.6 5L3.2 7.2H1.8L0.6 5.8Z', fill: PAPER }, mark); s('path', { d: 'M0 1.9L1 3.5L0 5.1L-1 3.5Z', fill: CORAL }, mark);
  const counts = {}, countAt = n => (counts[n] ??= (() => { const w = gameWord(g, String(n), 4.6, { font: F.brand, fill: PAPER, edge: PLATE }); w.setAttribute('transform', 'translate(0 9.4)'); return w; })());

  // the map: the site's halls, him, the charge, the downed; the loadout: health, four powers, the rounds in the rifle
  let map = null, foot = null;
  if (detail) {
    const m = s('g', { transform: `translate(${f2(4.4)} ${f2(2.6 + inset)}) scale(${f2(k)})` }, hud);
    s('rect', { width: 23, height: 19, rx: 3, fill: PLATE, opacity: 0.62 }, m);
    s('path', { d: 'M3 13.4H8.4V9.6H5.2V4.2H13V7H17.6V3.6H20.4V11H16.8V15.6H10.8V13H8.4', fill: '#AEB8DE', stroke: PAPER, 'stroke-width': 0.5, 'stroke-linejoin': 'round', opacity: 0.95 }, m);
    const him = s('g', {}, m); s('path', { d: 'M0 0L-3.2 -5.4H3.2Z', fill: YEL, opacity: 0.55 }, him); s('circle', { r: 1.3, fill: PAWN.tuan, stroke: PAPER, 'stroke-width': 0.5 }, him);
    const dot = s('path', { d: 'M0 -1.5L1.2 0L0 1.5L-1.2 0Z', fill: CORAL, transform: 'translate(9.4 7)' }, m);
    map = t => { const r = runAt(t), q = t < RUN[0] ? 0 : E.io2(clamp((t - RUN[0]) / (RUN[1] - RUN[0]))); him.setAttribute('transform', `translate(${f2(lerp(13.6, 11.4, q))} ${f2(lerp(13.6, 9.4, q))}) rotate(${f2(4 * Math.sin(t * 1.3) + 6 * r.bob - 12)})`); dot.setAttribute('opacity', f2(0.45 + 0.55 * beep(t))); };
    const b = s('g', { transform: `translate(${f2(cx)} 96.2) scale(${f2(k)})` }, hud);
    const word = (text, x, size, fill, anchor) => { const w = gameWord(b, text, size, { font: F.brand, fill, edge: PLATE, anchor }); w.setAttribute('transform', `translate(${x} 0)`); return w; };
    s('path', { d: 'M-35 -0.8H-33.8V-2H-32.2V-0.8H-31V0.8H-32.2V2H-33.8V0.8H-35Z', fill: '#7FE6DC', stroke: PLATE, 'stroke-width': 0.5 }, b); word('27', -29.6, 5, PAPER, 'start');
    const slots = POWERS.map((d, i) => { const q = s('g', { transform: `translate(${f2(-9.6 + i * 6.4)} 0)` }, b); const r = s('rect', { x: -2.7, y: -2.7, width: 5.4, height: 5.4, rx: 1.3, fill: PLATE, stroke: PAPER, 'stroke-width': 0.55 }, q); const p = s('path', { d, fill: i === 1 ? 'none' : '#7FE6DC', stroke: '#7FE6DC', 'stroke-width': i === 1 ? 0.8 : 0.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, q); return { r, p }; });
    const ammo = [5, 4, 3, 2, 1].map(n => word(String(n), 31, 5, YEL, 'end')); s('path', { d: 'M33 2V-0.6Q33 -2 33.9 -2.4Q34.8 -2 34.8 -0.6V2Z', fill: YEL, stroke: PLATE, 'stroke-width': 0.5 }, b);
    foot = t => {
      const used = t >= CAST.thrown && t < IDLE + 9e9, cast = t >= CAST.at && t < CAST.thrown;
      slots[0].r.setAttribute('fill', cast ? YEL : PLATE); slots[0].p.setAttribute('opacity', used ? 0.25 : 1);
      const { i } = roundAt(t), fired = KILLS.filter(q => q <= t && q >= KILL_STREAKS[i]).length; ammo.forEach((a, j) => show(a, j === Math.min(4, i || t < 0 ? fired : 4)));
    };
  }
  return { set(t) {
    const { i, end, won: over } = roundAt(t), dead = KILLS.filter(q => q <= t && q >= KILL_STREAKS[i]);
    robots.forEach((r, j) => { show(r.out, j < dead.length); const q = j < dead.length ? bump(t, dead[j], 0.18) : 0; r.c.setAttribute('transform', `translate(${f2(r.x)} ${f2(1.4 * q)})`); });
    const row = SCORE[i + (t >= end + 0.35 ? 1 : 0)], pop = 1 + 0.45 * bump(t, end + 0.35, 0.3);
    scores.forEach((w, j) => { for (const n in w) { show(w[n], +n === row[j]); if (+n === row[j]) w[n].setAttribute('transform', `translate(${f2((j ? 1 : -1) * (half + BAR.score / 2 - 0.2))} 4.4) scale(${f2(j ? 1 : pop)})`); } });
    const b = beep(t); plate.setAttribute('fill', over ? TEAL : b > 0.5 ? '#FF8A8D' : CORAL);
    show(mark, !over); show(won, over); mark.setAttribute('transform', `translate(0 3.6) scale(${f2(1 + 0.12 * b)}) translate(0 -3.6)`);
    for (const n in counts) show(counts[n], false); if (!over) show(countAt(secondsLeft(t)), true);
    map?.(t); foot?.(t);
  } };
}
