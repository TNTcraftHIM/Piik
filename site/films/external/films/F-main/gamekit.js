// F-main · what the two games on the shares have in common: small helpers, a word of a game's own, the K.O., the slam and
// the warm glow after a peak. Units are the picture's (100 to its height). games.js and duel.js draw with them.
import { s } from '../../engine/core.js';
import { clamp, E, ring } from '../S-kit/kit.js';
import { YEL, BLUE, MIS, F } from './look.js';

export const f2 = v => (+v).toFixed(2);
/** Show an element or not (kept on it: most stand as they are from one frame to the next). */
export const show = (el, on) => { if (el.shown !== !!on) { el.shown = !!on; el.style.display = on ? '' : 'none'; } };
export const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
/** The last of the times that has come (or null). */
export const lastOf = (ts, t) => { let v = null; for (const x of ts) if (t >= x) v = x; return v; };
export const starD = (r1, r2, n = 5, a0 = -Math.PI / 2) => {
  let d = '';
  for (let i = 0; i < n * 2; i++) { const a = a0 + (i * Math.PI) / n, r = i % 2 ? r2 : r1; d += (i ? 'L' : 'M') + f2(Math.cos(a) * r) + ' ' + f2(Math.sin(a) * r); }
  return d + 'Z';
};
export const poly = pts => `M${pts.map(([x, y]) => `${f2(x)} ${f2(y)}`).join('L')}Z`;

/** A word or number of the game's own: a pink plate off register under a fill with a blue edge (picture units). */
export function gameWord(parent, text, size, { fill = YEL, edge = BLUE, font = F.say, anchor = 'middle' } = {}) {
  const g = s('g', {}, parent);
  const at = { 'text-anchor': anchor, 'dominant-baseline': 'central', 'font-family': font, 'font-size': f2(size), text };
  s('text', { ...at, x: f2(size * 0.07), y: f2(size * 0.06), fill: MIS }, g);
  const tx = s('text', { ...at, x: 0, y: 0, fill, stroke: edge, 'stroke-width': f2(size * 0.09), 'stroke-linejoin': 'round' }, g);
  tx.style.paintOrder = 'stroke';
  return g;
}
/** The slam of a word: big, over, settling (1 at rest), 0 before t0. */
export const slam = (t, t0) => (t < t0 ? 0 : 1 + 0.9 * Math.max(0, 1 - (t - t0) / 0.09) * (1 - E.out2(clamp((t - t0) / 0.09))) + ring(t, t0 + 0.09, 0.18, 0.35, 3.2));
/**
 * The warm glow after a peak (cream, never white): a partial glow over GLOW.frames frames from the frame after t0, at
 * most GLOW.k strong, so the line art and the colours read on every frame (the room's burst and fifth use it too).
 */
export const GLOW = { k: 0.32, frames: 4 };
export const glowK = (t, t0) => {
  const f = (t - t0) * 60;
  return f < 1 - 1e-6 || f >= GLOW.frames + 1 - 1e-6 ? 0 : GLOW.k * (1 - (f - 1) / GLOW.frames);
};
export const CREAM = '#FFF3D0';

/**
 * The K.O. in the genre's weight (picture units): heavy wide letters leaning forward, a deep block under them, a fill
 * from cream to orange inside a thick outline. Placed by its parent.
 */
export function koWord(P, parent, text, size) {
  const g = s('g', { transform: 'skewX(-10)' }, parent);
  const at = { 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-family': F.brand, 'font-size': f2(size), 'font-weight': 900, style: { fontVariationSettings: "'wdth' 125" }, text };
  const gid = P.uid(), gr = s('linearGradient', { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 }, P.defs);
  for (const [o, c] of [[0, '#FFF8B8'], [0.48, '#FFD23F'], [1, '#FF7A2E']]) s('stop', { offset: o, 'stop-color': c }, gr);
  for (let i = 7; i >= 1; i--) s('text', { ...at, x: f2(i * 0.34), y: f2(i * 0.34), fill: '#26306B', stroke: '#26306B', 'stroke-width': f2(size * 0.13), 'stroke-linejoin': 'round' }, g);
  const tx = s('text', { ...at, x: 0, y: 0, fill: `url(#${gid})`, stroke: BLUE, 'stroke-width': f2(size * 0.09), 'stroke-linejoin': 'round' }, g);
  tx.style.paintOrder = 'stroke';
  return g;
}
