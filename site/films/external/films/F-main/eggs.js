// F-main · the small homages hidden in the pictures: each stands where something of the scene stood anyway,
// moves a little on its own and stops nothing; who knows it smiles, who does not sees a chicken, a ship, a mouse, a
// painting, a lamp. All drawn here, of nobody's: a shooter map's chicken, walking about the site and starting at each
// shot (chicken); the liner at sunset with two at its bow, arms out (liner); the mouse in the skirting's hole that waits
// for the cat to be gone (mouse); the girl with the pearl earring, a cat (pearlCat); the lamp beside the orange couch
// whose light goes out on the last beat (floorLamp). The Mona Lisa's eyes that follow what goes on are hers (pics.js).
import { s } from '../../engine/core.js';
import { clamp, lerp, E, TAU, ring } from '../S-kit/kit.js';
import { sprite, PIER } from './pics.js';
import { BEAT, KILLS } from './story.js';
import { PAPER, BLUE, PINK, YEL } from './look.js';
import { f2, bump, lastOf } from './gamekit.js';

// ====================================================================================== the shooter
/**
 * The chicken on the site (picture units, its feet at 0 0, 14 tall, facing right): it walks between two spots a few
 * steps apart, its head jerking along, pecks at the floor there, and hops with a flap at every shot. set(t, x, y, k):
 * x the middle of its walk.
 */
export function chicken(P, parent) {
  const body = sprite(P.layer(parent, true)), wing = sprite(P.layer(parent, true)), head = sprite(P.layer(parent, true));
  const WHITE = '#FFFFFF', RED = '#FF5A4F';
  const shadow = s('ellipse', { rx: 6, ry: 1.2, fill: '#1B1D3A', opacity: 0.22 }, parent);
  parent.insertBefore(shadow, parent.firstChild);
  const legs = [-1.2, 1.4].map(() => P.line(body.L, '', 0.75, '#F2A63B'));
  P.shape(body.L, 'path', { d: 'M-5 -7.2L-9.4 -12L-8.2 -8.4L-10.4 -8.8L-6 -4.6Z' }, '#DDE4F7');
  P.shape(body.L, 'path', { d: 'M-6.4 -6.4C-6.4 -9.4 -3.4 -9.6 0 -9.4C3 -9.2 5.4 -8.6 5.2 -5.6C5 -2.8 2.4 -1.6 -0.6 -1.6C-4 -1.6 -6.4 -3 -6.4 -6.4Z' }, WHITE);
  P.shape(wing.L, 'path', { d: 'M1.8 -0.8Q0.8 2.8 -1.8 2.8Q-4.2 2 -4.4 -0.8Q-1.4 -1.8 1.8 -0.8Z' }, '#DDE4F7');
  // (the neck and the head, about the neck's root at 0 0; its foot left open, so it grows out of the body)
  P.shape(head.L, 'path', { d: 'M0.4 -7.4C-0.8 -9.6 0.8 -10.6 1.2 -9.2C1.2 -11 3 -10.8 2.8 -9C3.8 -9.8 4.6 -8.8 3.8 -7.6Z' }, RED);
  const NECK = 'M-2.2 0.8C-2 -3 -1.4 -7.6 1.8 -7.6C4.6 -7.6 5 -5 4.2 -3C3.6 -1.4 3.4 0 2.8 1.4';
  P.shape(head.L, 'path', { d: `${NECK}Z` }, WHITE, 0); P.line(head.L, NECK);
  P.shape(head.L, 'path', { d: 'M4.4 -5.8L7 -4.7L4.3 -3.9Z' }, '#F2A63B');
  s('path', { d: 'M3.8 -3.8q1.6 0.4 0.6 2.2q-1.6 -0.2 -0.6 -2.2Z', fill: RED }, head.L.f);
  s('circle', { cx: 2.5, cy: -5.4, r: 0.75, fill: BLUE }, head.L.l);
  const WALK = 1.4 * BEAT, STAY = 2.6 * BEAT, SPAN = 6;
  return {
    set(t, x0, y, k) {
      const c = Math.floor(t / (WALK + STAY)), q = t - c * (WALK + STAY), way = c % 2 ? -1 : 1, walking = q < WALK, w = clamp(q / WALK);
      const x = x0 + way * lerp(-SPAN, SPAN, E.io2(w)) * k, step = Math.sin((q / BEAT) * 4 * Math.PI);
      const shot = lastOf(KILLS, t), since = shot == null ? 9 : t - shot, up = bump(t, shot ?? 99, 0.34), flap = since < 0.45 ? Math.sin(since * TAU * 9) * (1 - since / 0.45) : 0;
      const pecks = !walking && since > 0.6 ? Math.max(0, Math.sin(((q - WALK) / STAY) * 3 * TAU)) ** 2 * (q - WALK < STAY * 0.9 ? 1 : 0) : 0;
      const at = `translate(${f2(x)} ${f2(y - 6 * up * k)}) scale(${f2(way * k)} ${f2(k)})`;
      shadow.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) scale(${f2(k * (1 - 0.35 * up))})`);
      body.set(`${at} rotate(${f2(7 * pecks - 8 * up)} 0 -3)`);
      legs.forEach((el, i) => { const sw = walking ? 1.3 * step * (i ? -1 : 1) : 0, fx = (i ? 1.4 : -1.2) + sw; el.setAttribute('d', `M${i ? 1.2 : -1} -2L${f2(fx)} 0h1.5`); });
      wing.set(`${at} translate(-0.4 -5.4) rotate(${f2(-60 * Math.abs(flap))} 1.4 -0.6)`);
      head.set(`${at} translate(${f2(3 + (walking ? 0.9 * step : 0) + 0.8 * pecks)} ${f2(-7.4 + 2.2 * pecks)}) rotate(${f2(96 * pecks)})`);
    },
  };
}

// ====================================================================================== the pier
/**
 * The liner on the horizon (screen px, its waterline's middle at 0 0, about 320 long, its bow at the left): four
 * funnels, its lamps lit, and the two at the bow with their arms out. set(t) lets it steam on and its smoke drift.
 */
export function liner(parent, x, y) {
  const g = s('g', {}, parent), HULL = '#3A3570', DECK = '#FFE9CF', SHADE = '#E9B99A';
  const smoke = Array.from({ length: 6 }, (_, i) => s('circle', { r: 10 + 2.4 * i, fill: PIER.cloud, opacity: 0.75 - 0.1 * i }, g));
  s('path', { d: 'M-104 -34V-104M116 -34V-96M-104 -100L-30 -74M116 -92L70 -74', stroke: HULL, 'stroke-width': 3, fill: 'none' }, g);
  for (const fx of [-44, -8, 28, 64]) {
    s('path', { d: `M${fx - 10} -66L${fx - 6} -112H${fx + 12}L${fx + 8} -66Z`, fill: '#F08A4B' }, g);
    s('path', { d: `M${fx - 7} -102L${fx - 6} -112H${fx + 12}L${fx + 11} -102Z`, fill: HULL }, g);
  }
  s('path', { d: 'M-72 -52H100V-34H-72Z', fill: DECK }, g);
  s('path', { d: 'M-58 -70H86V-52H-58Z', fill: DECK }, g);
  s('path', { d: 'M-72 -38H100V-32H-72ZM-58 -55H86V-51H-58Z', fill: SHADE }, g);
  s('path', { d: 'M-156 -40Q-146 -34 -128 -34H146L136 8H-132Q-146 -14 -156 -40Z', fill: HULL }, g);
  s('path', { d: 'M-152 -32Q-142 -28 -128 -28H144', stroke: DECK, 'stroke-width': 3, fill: 'none' }, g);
  let lamps = '';
  for (let i = 0; i < 13; i++) lamps += `M${-112 + i * 19} -12h0.1`;
  for (let i = 0; i < 9; i++) lamps += `M${-48 + i * 16} -61h0.1`;
  s('path', { d: lamps, stroke: YEL, 'stroke-width': 5.5, 'stroke-linecap': 'round' }, g);
  s('path', { d: 'M-146 10H140M-120 17H112M-70 24H64', stroke: PIER.glit, 'stroke-width': 4, 'stroke-linecap': 'round', opacity: 0.6, fill: 'none' }, g);
  // the two at the bow: the one in front with both arms out to the wind, the other behind, holding on
  const two = s('g', { transform: 'translate(-140 -38)' }, g);
  s('path', { d: 'M3 0Q3 -22 12 -22Q21 -22 21 0Z', fill: '#5B7FE0' }, two);
  s('circle', { cx: 11, cy: -31, r: 9, fill: '#5B7FE0' }, two);
  const arms = s('path', { d: '', stroke: '#C2447F', 'stroke-width': 5.5, 'stroke-linecap': 'round', fill: 'none' }, two);
  s('path', { d: 'M-10 2Q-10 -17 -1 -17Q8 -17 8 2Z', fill: '#E0559A' }, two);
  s('circle', { cx: -2, cy: -25, r: 9, fill: '#E0559A' }, two);
  return t => {
    g.setAttribute('transform', `translate(${f2(x - 9 * t)} ${f2(y + 1.2 * Math.sin(t * 1.6))})`);
    arms.setAttribute('d', `M-1 -13L-27 ${f2(-19 + 1.6 * Math.sin(t * 5))}M-1 -13L25 ${f2(-19 - 1.6 * Math.sin(t * 5))}`);
    smoke.forEach((el, i) => { const q = ((t * 0.35 + i / 6) % 1 + 1) % 1; el.setAttribute('cx', f2(lerp(8, 170, q))); el.setAttribute('cy', f2(-118 - 26 * Math.sqrt(q))); el.setAttribute('r', f2(6 + 15 * q)); el.setAttribute('opacity', f2(0.75 * (1 - q))); });
  };
}

// ====================================================================================== the cat cartoon
/**
 * The mouse in the wall (picture units; x the hole's middle, y the floor): out with its cheese while the cat is away,
 * in at a dash as it comes, its face back in the hole's dark for the leap, then out again, nibbling. set(v): the
 * cartoon's own time.
 */
export function mouse(P, parent, x, y) {
  const L = P.layer(parent, true), at = { transform: `translate(${f2(x)} ${f2(y)})` }, g = { f: s('g', at, L.f), l: s('g', at, L.l) };
  const HOLE = 'M-4.6 0V-3.6A4.6 4.6 0 0 1 4.6 -3.6V0Z', OPEN = 'M-14 -14H14V8H-14Z', FUR = '#B9B4DA', EAR = '#FFB3CF';
  P.shape(g, 'path', { d: HOLE }, '#5B3A44');
  let edge;
  const inside = s('g', { 'clip-path': P.clip(c => { edge = s('path', { d: HOLE }, c); }) }, s('g', at, parent));
  const m = s('g', {}, inside);
  s('path', { d: 'M-2 -0.4Q-6 0.6 -5.6 -2.4', stroke: EAR, 'stroke-width': 0.6, 'stroke-linecap': 'round', fill: 'none' }, m);
  s('path', { d: 'M-2.6 0Q-2.8 -4 0 -4Q2.8 -4 2.6 0Z', fill: FUR, stroke: BLUE, 'stroke-width': 0.4 }, m);
  const hd = s('g', {}, m);
  for (const sd of [-1, 1]) { s('circle', { cx: sd * 2.3, cy: -7.4, r: 1.7, fill: FUR, stroke: BLUE, 'stroke-width': 0.4 }, hd); s('circle', { cx: sd * 2.3, cy: -7.3, r: 0.95, fill: EAR }, hd); }
  s('ellipse', { cy: -5, rx: 2.9, ry: 2.4, fill: FUR, stroke: BLUE, 'stroke-width': 0.4 }, hd);
  const eyes = [-1.1, 1.1].map(ex => { s('ellipse', { cx: ex, cy: -5.4, rx: 0.72, ry: 0.9, fill: PAPER }, hd); return s('circle', { cx: ex, cy: -5.3, r: 0.46, fill: BLUE }, hd); });
  s('circle', { cy: -4, r: 0.46, fill: PINK }, hd);
  s('path', { d: 'M0.9 -3.8l2.4 -0.5M0.9 -3.4l2.4 0.3M-0.9 -3.8l-2.4 -0.5M-0.9 -3.4l-2.4 0.3', stroke: BLUE, 'stroke-width': 0.18 }, hd);
  const cheese = s('g', {}, m);
  s('path', { d: 'M-1.9 0.6L2 -0.6V1.5H-1.9Z', fill: YEL, stroke: BLUE, 'stroke-width': 0.35, 'stroke-linejoin': 'round' }, cheese);
  s('circle', { cx: 0.6, cy: 0.7, r: 0.3, fill: '#E39B2A' }, cheese);
  return {
    set(v) {
      const away = 1 - E.io2(clamp((v - 0.1) / 0.09)), out = Math.max(away, E.out2(clamp((v - 1.36) / 0.22))), peek = E.out2(clamp((v - 0.62) / 0.14));
      const look = v < 0.2 ? -0.42 : v < 1.36 ? lerp(-0.3, 0.42, clamp((v - 0.6) / 0.6)) : 0.1, nib = out > 0.9 ? Math.abs(Math.sin(v * 13)) : 0;
      // (out, it stands in front of the hole, a little to the side; it slips in, then down into the dark, where only its
      // face shows as it peeks)
      const front = clamp(out * 2 - 1), deep = 1 - clamp(out * 2);
      edge.setAttribute('d', front > 0 ? OPEN : HOLE);
      m.setAttribute('transform', `translate(${f2(3.6 * front)} ${f2(1.5 * front + lerp(9, 1.2, peek) * deep)}) scale(${f2(1 + 0.12 * front)})`);
      hd.setAttribute('transform', `rotate(${f2(v < 1.36 ? 0 : 3 * Math.sin(v * 3))}) translate(0 ${f2(0.25 * nib)})`);
      eyes.forEach((e, i) => e.setAttribute('cx', f2((i ? 1.1 : -1.1) + look)));
      cheese.setAttribute('transform', `translate(0 ${f2(-2.6 - 0.35 * nib)})`);
      cheese.style.display = out > 0.3 ? '' : 'none';
    },
  };
}
/** The picture on the cartoon's wall (its middle x, its top y; 15 × 17.6): after Vermeer's girl, a cat with the pearl. */
export function pearlCat(P, L, x, y) {
  P.shape(L, 'rect', { x: f2(x - 7.5), y, width: 15, height: 17.6, rx: 0.8 }, '#F3C766');
  const g = s('g', { transform: `translate(${f2(x)} ${f2(y + 1.5)})`, 'clip-path': P.clip(c => s('rect', { x: -6, y: 0, width: 12, height: 14.6 }, c)) }, L.f);
  s('rect', { x: -6, y: 0, width: 12, height: 14.6, fill: '#20223A' }, g);
  // the shoulder in ochre and the white collar; the cloth's yellow end falling behind; the ears; the face turned back
  // to us; the blue cloth round the head; the pearl
  s('path', { d: 'M-4.6 15C-4.4 11.6 -2 10.2 1 10.2C4 10.4 5.6 12.4 5.8 15Z', fill: '#B5813C' }, g);
  s('path', { d: 'M-2.8 11.2Q0 12.6 2.8 10.4L3 9.2Q0 11 -2.4 9.8Z', fill: '#FBF7EC' }, g);
  s('path', { d: 'M2 1.6C4.6 2 5.2 5.4 4.8 11L2.9 10.6C3.2 6.6 2.8 4.6 1.4 3Z', fill: '#F2C94C' }, g);
  s('path', { d: 'M-3.9 3.8L-4 0.5L-1.4 2.2ZM1 1.9L3.4 0.1L3.7 3.6Z', fill: '#FFB466' }, g);
  s('ellipse', { cx: -0.4, cy: 6.3, rx: 3.7, ry: 3.6, fill: '#FFCB8C' }, g);
  s('path', { d: 'M1.6 3.4C3 4.6 3.4 7 2.2 9C3.2 8.2 3.6 7.2 3.4 5.6Z', fill: '#EE9F55', opacity: 0.7 }, g);
  s('path', { d: 'M-4.2 5C-4.2 2.4 -2.4 1.3 -0.3 1.3C2 1.3 3.7 2.6 3.5 5.4C1.6 3.9 -1.8 3.6 -4.2 5Z', fill: '#4E7FE0' }, g);
  s('path', { d: 'M-3.6 3.6C-2 2.6 1 2.6 3 4', stroke: '#8FB4FF', 'stroke-width': 0.45, fill: 'none', 'stroke-linecap': 'round' }, g);
  for (const ex of [-2, 0.9]) { s('ellipse', { cx: ex, cy: 6.4, rx: 0.72, ry: 0.92, fill: '#2A2346' }, g); s('circle', { cx: ex - 0.2, cy: 6.05, r: 0.27, fill: '#FFFFFF' }, g); }
  s('path', { d: 'M-0.95 7.6h0.7l-0.35 0.4Z', fill: '#E8638A' }, g);
  s('ellipse', { cx: -0.6, cy: 8.6, rx: 0.55, ry: 0.36, fill: '#D9536F' }, g);
  s('path', { d: 'M-2.6 7.9l-1.8 -0.2M-2.6 8.3l-1.7 0.3M1.3 7.9l1.6 -0.2', stroke: '#FFF3DC', 'stroke-width': 0.16 }, g);
  s('circle', { cx: 3, cy: 9.1, r: 0.92, fill: '#EDF3FF' }, g);
  s('circle', { cx: 2.7, cy: 8.8, r: 0.34, fill: '#FFFFFF' }, g);
}

// ====================================================================================== the last couch
/**
 * The floor lamp beside the couch (screen px; x its pole, y the floor): a yellow shade on a tall pole, its light on the
 * wall and the floor, a cord with a bead to pull. set(t, off): off the moment the cord is pulled and the light is out.
 */
export const LAMP = { cord: [44, -352], pull: 22 };
export function floorLamp(Pt, parent, x, y) {
  const g = s('g', { transform: `translate(${x} ${y})` }, parent);
  const light = s('g', {}, g);
  s('path', { d: 'M-70 -372L-150 0H190L70 -372Z', fill: YEL, opacity: 0.28 }, light);
  s('ellipse', { cx: 0, cy: -420, rx: 120, ry: 112, fill: YEL, opacity: 0.35 }, light);
  Pt.shape(g, 'rect', { x: -6, y: -380, width: 12, height: 374, rx: 6 }, BLUE, { lineW: 0.01 });
  Pt.shape(g, 'ellipse', { cx: 0, cy: -4, rx: 46, ry: 11 }, '#8FA6E8', { lineW: 5 });
  const cord = s('path', { d: '', stroke: BLUE, 'stroke-width': 4, 'stroke-linecap': 'round', fill: 'none' }, g);
  const bead = s('circle', { r: 8, fill: PINK, stroke: BLUE, 'stroke-width': 4 }, g);
  const SHADE = 'M-40 -480H40L74 -372H-74Z';
  Pt.shape(g, 'path', { d: SHADE }, YEL, { lineW: 5 });
  const dark = s('path', { d: SHADE, fill: '#3A3570' }, g);
  dark.style.mixBlendMode = 'multiply';
  const clicks = s('path', { d: 'M-92 -470l-22 -14M-100 -430h-26M92 -470l22 -14M100 -430h26', stroke: BLUE, 'stroke-width': 6, 'stroke-linecap': 'round', fill: 'none' }, g);
  return (t, off) => {
    const q = t - off, drop = LAMP.pull * Math.max(bump(t, off - 0.09, 0.2), 0), sway = 5 * ring(t, off + 0.1, 1, 0.3, 2.4);
    light.setAttribute('opacity', q >= 0 ? '0' : '1');
    dark.setAttribute('opacity', q >= 0 ? '0.3' : '0');
    const [cx, cy] = LAMP.cord;
    cord.setAttribute('d', `M${cx} -376L${f2(cx + sway)} ${f2(cy + 56 + drop)}`);
    bead.setAttribute('cx', f2(cx + sway)); bead.setAttribute('cy', f2(cy + 60 + drop));
    clicks.style.display = q >= 0 && q < 0.16 ? '' : 'none';
  };
}
