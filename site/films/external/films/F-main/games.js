// F-main · the pictures the shares show, our own, printed as the film prints (pics.js: pale tints a little off register
// over a paper knockout, a blue line that boils eight times a second): 阿团's first-person shooter in a hall of little
// helmeted robots and 大聪明's fight, which 阿点 takes over (the remote card); PICS names them with 阿点's Mona Lisa
// and 小圆's camera at the pier (pics.js). Each peak sits at the picture's centre. One script a game for the whole film:
// every screen that draws a game at the same t shows the same instant (his laptop, the room's tiles, the homes'
// devices). Inside a picture: the fighters' names under their bars, the remote card's K.O. and a helmet's PING,
// besides them only numbers; the shooter counts a streak's kills in its own wordless emblem at the bottom
// (KILL_EMBLEM). No layout, character, HUD or logo of an existing game. Units: 100 to the picture's height (u), W wide.
// Every frame a pure function of film time (engine/ENGINE.md).
import { s } from '../../engine/core.js';
import { clamp, lerp, E, spring, ring, rng } from '../S-kit/kit.js';
import { PAWN } from '../S-kit/ui.js';
import { printer, sprite, drawPic, pierPic } from './pics.js';
import { T, BEAT, EIGHTH, SIXTEENTH, KILLS, KILL_STREAKS, READY } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F } from './look.js';
import { f2, show, bump, lastOf, starD, poly, gameWord } from './gamekit.js';
import { fightPic } from './duel.js';
import { chicken } from './eggs.js';
import { TEAL, CORAL, runAt, knifeK, charge, wall, knife, caster, roundHud } from './clutch.js';
export { glowK, GLOW } from './gamekit.js';

// ====================================================================================== the shooter
/**
 * The shooter, first person, in the language every shooter speaks. A hall in perspective (HALL): side walls, floor
 * tiles and ceiling lamps running to one vanishing point, a yellow band along the walls, crates, a doorway in the back
 * wall. A sniper rifle as the view model in the lower right (RIFLE), pointing in toward the crosshair: a long barrel, a
 * scope on top that he never uses, a bolt, his green hand on the grip in its sleeve, his other hand under the forend.
 * Little robots in helmets (BOT). Each of KILLS: the shot (muzzle flash, tracer, recoil, then the bolt worked), the
 * white hit marker on the crosshair, the target's helmet popping off and spinning up with a PING star, its antenna
 * springing, the robot toppling backwards; a line drops into the kill feed at the top right (a rifle, a headshot: a
 * robot's head under a crosshair, the robot's face), each streak's fifth flashing gold, and the kill emblem at the
 * bottom centre lights one of its triangles (KILL_EMBLEM). The next robot walks out of the doorway into the crosshair.
 * The opening's 360 (WHIP): from T.cuts[1] the view whips left round the whole hall, a strip of its four sides smeared
 * by the speed, and stops on READY with the opening's fifth robot in the crosshair; it sees him (!). The four its
 * streak has already downed lie about the hall (DOWNED).
 */
const HALL = {
  vy: 41, hw: 34, hwK: 0.3, top: 21, bot: 57, door: { hw: 8.6, top: 29.5 }, band: [47.4, 50.6],
  wall: '#F4D3A8', back: '#FBE6C4', floor: '#EFDDBE', tile: '#D3B98C', sky: '#9ADCF6', cloud: '#F4FBFF', trim: '#FFF6E2',
  dark: '#2A2F5E', crate: '#EDB878', side: ['#F4D3A8', '#F1C9A4', '#F6DBB6', '#EFCDAE'],
};
/** The robots' colours (robot units: feet at 0 0, the helmet's top at -37.6). */
const BOT = { body: '#DDE4F7', limb: '#C2CBEB', joint: '#8E97C8', helmet: '#FF6B4A', visor: '#2A2F5E', eye: '#8FE3FF' };
/** The helmet in its own units, its brim's middle at 0 0: the dome, the brim, the stripe; where it sits on the head. */
const HELMET = {
  dome: 'M-8.3 0.4C-8.3 -6.9-4.6 -9.8 0 -9.8C4.6 -9.8 8.3 -6.9 8.3 0.4Z',
  brim: 'M-9.8 0H9.8Q10.3 1.8 8.8 2.2H-8.8Q-10.3 1.8-9.8 0Z',
  stripe: 'M-1.3 -9.7H1.3V0.4H-1.3Z',
  at: -27.8,
};
/**
 * The target: its feet where it stands (its helmet just over the brim on the crosshair at 50), a step back from the
 * depth where a robot is drawn at k = 1 (near; every robot scales with its feet's distance below the horizon), so that
 * the kill emblem has the floor under it to itself; its walk out of the doorway (s). A hit: the
 * helmet's pop (speed up, gravity, spin a second, drift, units), the antenna's length, the topple (its start after the
 * hit, its length, how flat it lies); the PING star's pop, stand and end; the hit marker's, the muzzle flash's and the
 * tracer's lives; how long a downed robot stays once the next walks in. The kill feed (its first line's centre, the
 * lines' step, a line's size, the gold of a streak's fifth).
 */
const SHOT = {
  feet: 75, near: 80, aim: 50, walk: 0.55, pop: { v: 150, g: 230, spin: 620, drift: 34 }, antenna: 7.5,
  fall: { at: 0.12, d: 0.3, flat: 0.3 }, ping: [0.035, 0.32, 0.45], hit: 0.22, flash: 0.08, tracer: 0.065, gone: 0.15,
  feed: { y: 14, gap: 6.4, w: 33, h: 5.6, gold: '#FFC93C' },
};
/** The target's head's lowest point where it stands (picture units; its head's box ends 18.6 robot units over its feet). */
export const TARGET_CHIN = SHOT.feet - 18.6 * (SHOT.feet - HALL.vy) / (SHOT.near - HALL.vy);
/** The four the opening's streak has already downed, lying about the hall: across from the centre, feet. */
const DOWNED = [[-28, 63], [25, 60.5], [-37, 92], [42, 89]];
/** Each streak's kills (film s), the first streak's four from before the film included; the streak running at t. */
const STREAKS = KILL_STREAKS.map((s0, i) => KILLS.filter(k => k >= s0 && (i + 1 === KILL_STREAKS.length || k < KILL_STREAKS[i + 1])));
const streakOf = t => { let i = 0; KILL_STREAKS.forEach((s0, k) => { if (t >= s0) i = k; }); return i; };
/**
 * The kill emblem, the shooters' habit of a kill icon at the bottom centre with marks round it counting a streak, drawn
 * as nobody's: a round little skull (two big round eye holes with a glint, a tiny nose, a short row of teeth) in a ring
 * of five rounded triangles pointing out, the first at the top and the rest clockwise, on a round dark plate as the
 * kill feed's lines are; no word and no number. It stands through a streak from its first kill: each kill lights a
 * triangle pink with a small pop; the fifth lights the last and the whole ring flashes gold for a beat with a short
 * shine, its plate's rim gold with it, then it fades. A streak's fifth is the film's big moment of it: the emblem
 * springs out of the picture big in front of everything (emblem.js), and the picture it left keeps its place empty
 * while it is out (lift). Emblem units, its centre at 0 0: where it stands in the picture and its size (under the
 * target's feet, clear of them, and whole on the opening's close camera up to the payoff); the ring (the triangles' base
 * and tip radii, half a base, how round their corners); the plate (its radius, its colour and opacity, the kill feed's,
 * its gold rim's width); the pink plate's offset; the empty triangles' opacity; a kill's pop (s, how big); the gold (its
 * length, its two tones); the shine (its length, its rays' radii); the way out (s); its pulse on the room's call for one
 * more (time, length, how much).
 */
export const KILL_EMBLEM = {
  y: 83.9, k: 0.9, ring: [6.6, 9.2, 1.9, 0.32], disc: [9.4, HALL.dark, 0.84, 0.9], plate: [0.6, 0.5], empty: 0.5, pop: [0.18, 0.6],
  gold: [BEAT, '#FFC93C', '#FFE88A'], shine: [0.32, 10.4, 13.2], out: 0.25, cue: [T.jeer, 0.22, 0.16],
};
/**
 * When a streak's fifth is out of its picture, big over the film (emblem.js), film s: [its fifth, back into the picture
 * from, home]. The opening's holds through the hit stop; the live one through the eighth and sixteenth after it, until
 * the room's answer lands.
 */
export const EMBLEM_OUT = {
  open: [T.payoff, T.hold, T.hold + 0.2],
  live: [T.fifth, T.fifth + EIGHTH + SIXTEENTH, T.fifth + EIGHTH + SIXTEENTH + 0.18],
};
/** The gold's tone u s into it: the two tones flashing. */
export const emblemGold = u => (Math.cos(u * 26) > 0 ? KILL_EMBLEM.gold[2] : KILL_EMBLEM.gold[1]);
/** The skull, emblem units: its head and jaw; its eyes (centres, radius; the glint's offset and radius); nose; teeth. */
const SKULL = {
  head: 'M-2.7 2.9A4.4 4.4 0 1 1 2.7 2.9V4Q2.7 4.9 1.8 4.9H-1.8Q-2.7 4.9-2.7 4Z',
  eyes: [[-1.7, 0.2], [1.7, 0.2]], eyeR: 1.5, glint: [-0.5, -0.55, 0.45],
  nose: 'M-0.5 1.9H0.5L0 2.6Z', teeth: 'M-0.9 3.5V4.5M0 3.5V4.5M0.9 3.5V4.5',
};
/** A triangle pointing up (outward at the ring's top), its corners rounded: half its base hb, base at -r0, tip at -r1. */
function roundTri(hb, r0, r1, c) {
  const P = [[-hb, -r0], [hb, -r0], [0, -r1]];
  return P.map((v, i) => {
    const a = P[(i + 2) % 3], b = P[(i + 1) % 3];
    return `${i ? 'L' : 'M'}${f2(lerp(v[0], a[0], c))} ${f2(lerp(v[1], a[1], c))}Q${f2(v[0])} ${f2(v[1])} ${f2(lerp(v[0], b[0], c))} ${f2(lerp(v[1], b[1], c))}`;
  }).join('') + 'Z';
}
/** The streak running at game time t: its kills, how many have landed, how long since its fifth (negative before). */
export function streakAt(t) {
  const ks = STREAKS[streakOf(t)];
  return { ks, lit: ks.filter(k => k <= t).length, u: t - (ks[4] ?? Infinity) };
}
/** n rays round a centre from radius a out to b, the first half a step right of the top. */
function raysD(a, b, n = 10) {
  let d = '';
  for (let i = 0; i < n; i++) { const an = ((i + 0.5) / n) * 2 * Math.PI; d += `M${f2(Math.sin(an) * a)} ${f2(-Math.cos(an) * a)}L${f2(Math.sin(an) * b)} ${f2(-Math.cos(an) * b)}`; }
  return d;
}
/** The skull's bounce on the fifth, u s after it (its size). */
export const skullBounce = u => (u >= 0 ? 1 + 0.18 * (1 - E.out2(clamp(u / KILL_EMBLEM.pop[0]))) : 1);
/**
 * The emblem's drawing in `parent`, emblem units round its centre, its line `line` wide (the HUD's, or the big one's
 * over the film): paint(t, ks, tone, sk) lights the triangles of the streak whose kills are `ks` that have landed by t,
 * each popping as it lands, in `tone` (pink, or a gold that rims the plate too), the skull at size sk.
 */
export function emblemArt(parent, line = 0.6) {
  const KE = KILL_EMBLEM, [r0, r1, hb, c] = KE.ring, rc = (r0 + r1) / 2, tri = roundTri(hb, r0, r1, c);
  const g = s('g', {}, parent);
  const disc = s('circle', { r: KE.disc[0], fill: KE.disc[1], 'fill-opacity': KE.disc[2], 'stroke-width': KE.disc[3] }, g);
  const ink = { stroke: BLUE, 'stroke-width': line, 'stroke-linejoin': 'round' };
  const plate = s('g', { transform: `translate(${KE.plate[0]} ${KE.plate[1]})` }, g);
  const skullPlate = s('path', { d: SKULL.head, fill: MIS }, plate);
  const tris = [0, 1, 2, 3, 4].map(() => ({ plate: s('path', { d: tri, fill: MIS }, plate) }));
  const skull = s('g', {}, g);
  s('path', { d: SKULL.head, fill: PAPER, ...ink }, skull);
  for (const [x, y] of SKULL.eyes) {
    s('circle', { cx: x, cy: y, r: SKULL.eyeR, fill: BLUE }, skull);
    s('circle', { cx: x + SKULL.glint[0], cy: y + SKULL.glint[1], r: SKULL.glint[2], fill: PAPER }, skull);
  }
  s('path', { d: SKULL.nose, fill: BLUE, ...ink, 'stroke-width': line / 2 }, skull);
  s('path', { d: SKULL.teeth, fill: 'none', stroke: BLUE, 'stroke-width': line * 0.75, 'stroke-linecap': 'round' }, skull);
  for (const tr of tris) tr.el = s('path', { d: tri, ...ink }, g);
  return {
    g,
    paint(t, ks, tone, sk = 1) {
      const lit = ks.filter(k => k <= t).length;
      disc.setAttribute('stroke', tone === PINK ? 'none' : tone);
      tris.forEach((tr, i) => {
        const q = (t - ks[i]) / KE.pop[0], pk = q >= 0 ? 1 + KE.pop[1] * (1 - E.out2(clamp(q))) : 1;
        const tf = `rotate(${72 * i}) translate(0 ${-rc}) scale(${f2(pk)}) translate(0 ${rc})`;
        tr.el.setAttribute('transform', tf); tr.plate.setAttribute('transform', tf);
        tr.el.setAttribute('fill', i >= lit ? PAPER : tone);
        tr.el.setAttribute('fill-opacity', i >= lit ? KE.empty : 1);
        show(tr.plate, i < lit);
      });
      skull.setAttribute('transform', `scale(${f2(sk)})`);
      skullPlate.setAttribute('transform', `scale(${f2(sk)})`);
    },
  };
}
/**
 * The kill emblem in `parent` (HUD, picture units); set(t, x, ft) places it at x and counts the streak running at game
 * time t. While film time ft is in one of `lift` ([from, to], film s) it is out of this picture, big over the film.
 */
function killEmblem(parent, lift) {
  const KE = KILL_EMBLEM, art = emblemArt(parent), g = art.g;
  // the shine: short rays round the ring (blue under paper, as the crosshair is drawn) and a sparkle at its upper right
  const shine = s('g', {}, g);
  const rays = [[1.4, BLUE], [0.7, PAPER]].map(([w, col]) => s('path', { d: '', fill: 'none', stroke: col, 'stroke-width': w, 'stroke-linecap': 'round' }, shine));
  const sparkle = s('path', { d: starD(2.8, 0.8, 4), fill: YEL, stroke: BLUE, 'stroke-width': 0.35, 'stroke-linejoin': 'round' }, shine);
  return {
    set(t, x, ft) {
      const { ks, lit, u } = streakAt(t);
      const on = lit > 0 && u < KE.gold[0] + KE.out && !lift.some(([a, b]) => ft >= a && ft < b);
      show(g, on);
      if (!on) return;
      const out = E.in2(clamp((u - KE.gold[0]) / KE.out)), last = ks[lit - 1], [cue, cueD, cueK] = KE.cue;
      const k = KE.k * spring(t - ks[0], 0.35, 4) * (1 + 0.1 * bump(t, last, KE.pop[0]) + cueK * bump(ft, cue, cueD)) * (1 - 0.1 * out);
      g.setAttribute('transform', `translate(${f2(x)} ${KE.y}) scale(${f2(k)})`);
      g.setAttribute('opacity', f2(1 - out));
      art.paint(t, ks, u >= 0 ? emblemGold(u) : PINK, skullBounce(u));
      const sq = u >= 0 ? u / KE.shine[0] : -1;
      show(shine, sq >= 0 && sq < 1);
      if (sq >= 0 && sq < 1) {
        const a = lerp(KE.shine[1], KE.shine[2], E.out2(sq)), d = raysD(a, a + 2.2 * (1 - sq));
        for (const r of rays) { r.setAttribute('d', d); r.setAttribute('opacity', f2(1 - sq)); }
        sparkle.setAttribute('transform', `translate(7.4 -7.4) rotate(${f2(90 * sq)}) scale(${f2(Math.sin(Math.PI * sq) * 1.2)})`);
      }
    },
  };
}
/**
 * The opening's 360: how much is still to turn at the cut (turns; a turn is the strip's four sides), the settle after
 * the stop (units, damping, Hz), the smear (blur per unit of speed a frame, its most), the speed lines.
 */
const WHIP = { turns: 1.125, settle: [1.6, 0.4, 4], blur: 0.42, blurMax: 34, lines: 8 };
/**
 * The sniper rifle, in its own units from the picture's lower right corner and scaled with the picture's width: its
 * axis from the grip (A) to the muzzle (M), its parts narrowing toward the muzzle (taper); the recoil (back along the
 * axis, the muzzle's climb in degrees), the bolt worked after the shot (its start and length, s); its colours, his
 * hand's (PAWN.tuan) and his sleeve's.
 */
const RIFLE = {
  A: [-16, -16], M: [-64, -42], taper: 0.45, kick: [3.4, 6.5], bolt: [0.2, 0.3],
  metal: '#3A3F68', metalL: '#5E66A0', wood: '#C98A4B', scope: '#2A2F5E', lens: '#8FE3FF', sleeve: '#2B9A5E', cuff: '#E9F7EE',
};

/** The hall's geometry for a picture W wide: its centre, the back wall's half width and sides, where its lines meet the edges. */
function hallGeom(W) {
  const cx = W / 2, hw = Math.min(HALL.hw, HALL.hwK * W), { vy, top, bot } = HALL;
  // a line from the vanishing point through the back wall's edge at height y, at the picture's edge
  const edge = y => vy + (y - vy) * (cx + 2) / hw;
  const ceilX = y => hw * (vy - y) / (vy - top);
  return { W, cx, hw, vy, x0: cx - hw, x1: cx + hw, yE: edge(bot), bandE: HALL.band.map(edge), ceilX };
}
/** The front of the hall at ox (picture units): ceiling and lamps, side walls with the band, back wall, doorway, floor. */
function hallFront(P, g, G, ox, small) {
  const { W, cx, hw, vy, x0, x1, yE, bandE, ceilX } = G, { top, bot, door, band } = HALL;
  const X = x => ox + x;
  const L = P.layer(g);
  const c0 = ceilX(-2);
  // (the open sky over the walls, two clouds)
  P.shape(L, 'path', { d: poly([[X(-2), -2], [X(W + 2), -2], [X(W + 2), top + 1], [X(-2), top + 1]]) }, HALL.sky, 0);
  for (const [x, y, k] of [[-24, 12, 1], [21, 7, 0.8]]) s('path', { d: `M${f2(X(cx + x) - 9 * k)} ${f2(y + 3 * k)}a${f2(3.4 * k)} ${f2(3.4 * k)} 0 0 1 ${f2(4 * k)} ${f2(-4.6 * k)}a${f2(5 * k)} ${f2(5 * k)} 0 0 1 ${f2(9 * k)} 0a${f2(3.4 * k)} ${f2(3.4 * k)} 0 0 1 ${f2(4 * k)} ${f2(4.6 * k)}Z`, fill: HALL.cloud }, L.f);
  for (const sd of [-1, 1]) {
    const e = sd < 0 ? -2 : W + 2, xb = sd < 0 ? x0 : x1;
    P.shape(L, 'path', { d: poly([[X(e), -2], [X(cx + sd * c0), -2], [X(xb), top], [X(xb), bot], [X(e), yE]]) }, HALL.wall, 0);
    s('path', { d: poly([[X(e), bandE[0]], [X(xb), band[0]], [X(xb), band[1]], [X(e), bandE[1]]]), fill: TEAL }, L.f);
    // (the wall's coping, running to the vanishing point)
    s('path', { d: poly([[X(cx + sd * c0), -2], [X(cx + sd * (c0 + 7)), -2], [X(xb), top + 2.2], [X(xb), top]]), fill: HALL.trim }, L.f);
  }
  P.shape(L, 'rect', { x: X(x0), y: top, width: f2(x1 - x0), height: bot - top }, HALL.back, 0);
  s('rect', { x: X(x0), y: band[0], width: f2(x1 - x0), height: f2(band[1] - band[0]), fill: TEAL }, L.f);
  s('rect', { x: X(x0), y: top, width: f2(x1 - x0), height: 2.2, fill: HALL.trim }, L.f);
  const dw = Math.min(door.hw, hw * 0.3);
  // (the arch the robots come through, its stones; the site's letter painted on the wall, a cloth on the other side)
  const arch = (w, y) => `M${f2(X(cx - w))} ${bot}V${f2(y + w)}A${f2(w)} ${f2(w)} 0 0 1 ${f2(X(cx + w))} ${f2(y + w)}V${bot}Z`;
  P.shape(L, 'path', { d: arch(dw + 2.6, door.top - 2.8) }, HALL.trim, P.lw * 0.7);
  P.shape(L, 'path', { d: arch(dw, door.top) }, HALL.dark);
  const mx = (x1 - x0) * 0.335, ms = Math.min(1, hw / 34);
  s('circle', { cx: f2(X(cx - mx)), cy: 35.4, r: f2(6.6 * ms), fill: 'none', stroke: CORAL, 'stroke-width': f2(1.3 * ms) }, L.f);
  s('path', { d: 'M-3.6 3.8L-0.9 -4H0.9L3.6 3.8H1.7L1.1 2H-1.1L-1.7 3.8ZM-0.6 0.5H0.6L0 -1.5Z', fill: CORAL, 'fill-rule': 'evenodd', transform: `translate(${f2(X(cx - mx))} 35.2) scale(${f2(ms)})` }, L.f);
  P.shape(L, 'path', { d: `M${f2(X(cx + mx - 4 * ms))} 27h${f2(8 * ms)}v${f2(15 * ms)}l${f2(-4 * ms)} -3l${f2(-4 * ms)} 3Z` }, TEAL, P.lw * 0.7);
  s('path', { d: starD(2.6 * ms, 1.1 * ms), transform: `translate(${f2(X(cx + mx))} ${f2(27 + 6 * ms)})`, fill: YEL }, L.f);
  P.shape(L, 'path', { d: poly([[X(-2), yE], [X(x0), bot], [X(x1), bot], [X(W + 2), yE], [X(W + 2), 102], [X(-2), 102]]) }, HALL.floor, 0);
  // the floor's tiles, running to the vanishing point
  const tiles = s('g', { stroke: HALL.tile, 'stroke-width': small ? 0.6 : 0.4, fill: 'none' }, L.f);
  for (let k = 0; k <= 6; k++) { const xk = x0 + (k / 6) * (x1 - x0), xb = cx + (xk - cx) * (102 - vy) / (bot - vy); s('path', { d: `M${f2(X(xk))} ${bot}L${f2(X(xb))} 102` }, tiles); }
  for (let j = 1; j < 5; j++) { const y = vy + (bot - vy) * 1.32 ** j, a = hw * (y - vy) / (bot - vy); s('path', { d: `M${f2(X(Math.max(-2, cx - a)))} ${f2(y)}H${f2(X(Math.min(W + 2, cx + a)))}` }, tiles); }
  // its edges in the blue line
  P.line(L, `M${f2(X(x0))} ${top}H${f2(X(x1))}V${bot}H${f2(X(x0))}Z`, P.lw);
  P.line(L, `M${f2(X(x0))} ${top}L${f2(X(cx - c0))} -2M${f2(X(x1))} ${top}L${f2(X(cx + c0))} -2M${f2(X(x0))} ${bot}L${f2(X(-2))} ${f2(yE)}M${f2(X(x1))} ${bot}L${f2(X(W + 2))} ${f2(yE)}`, P.lw);
  return L;
}
/** A crate standing on the floor: its front face x, y (top), w, h; its top and the side toward the centre recede (f). */
function crate(P, L, G, ox, x, y, w, h, f = 0.86, tech = false) {
  const toward = ([px, py]) => [G.cx + (px - G.cx) * f, G.vy + (py - G.vy) * f];
  const X = ([px, py]) => [ox + px, py];
  const a = [x, y], b = [x + w, y], c = [x + w, y + h], d = [x, y + h];
  const [sa, sb] = x + w < G.cx ? [b, c] : [a, d];
  P.shape(L, 'path', { d: poly([sa, sb, toward(sb), toward(sa)].map(X)) }, tech ? '#4C5A9C' : '#D99A5C');
  P.shape(L, 'path', { d: poly([a, b, toward(b), toward(a)].map(X)) }, tech ? '#A9B6E6' : '#F6CF98');
  P.shape(L, 'path', { d: poly([a, b, c, d].map(X)) }, tech ? '#7383C6' : HALL.crate);
  if (tech) {
    // (a lit core behind a slot, rivets at the corners)
    s('rect', { x: f2(ox + x + w * 0.2), y: f2(y + h * 0.36), width: f2(w * 0.6), height: f2(h * 0.24), rx: 1, fill: HALL.dark }, L.f);
    s('rect', { x: f2(ox + x + w * 0.26), y: f2(y + h * 0.42), width: f2(w * 0.48), height: f2(h * 0.12), rx: 0.7, fill: '#7FE6DC' }, L.f);
    for (const [qx, qy] of [[0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]]) s('circle', { cx: f2(ox + x + w * qx), cy: f2(y + h * qy), r: 0.6, fill: HALL.dark }, L.f);
    return;
  }
  P.line(L, `M${f2(ox + x + 1.4)} ${f2(y + 1.4)}L${f2(ox + x + w - 1.4)} ${f2(y + h - 1.4)}M${f2(ox + x + w - 1.4)} ${f2(y + 1.4)}L${f2(ox + x + 1.4)} ${f2(y + h - 1.4)}`, P.lw * 0.8);
}
/** One of the hall's other three sides, face on, for the 360 (picture units from ox): the wall, the band, the floor, its things. */
function hallSide(P, g, G, ox, i) {
  const { W, yE, bandE } = G;
  const L = P.layer(g);
  P.shape(L, 'rect', { x: ox - 0.5, y: -2, width: f2(W + 1), height: 16 }, HALL.sky, 0);
  P.shape(L, 'rect', { x: ox - 0.5, y: 12, width: f2(W + 1), height: f2(yE - 12) }, HALL.side[i], 0);
  s('rect', { x: ox - 0.5, y: f2(bandE[0]), width: f2(W + 1), height: f2(bandE[1] - bandE[0]), fill: TEAL }, L.f);
  P.shape(L, 'rect', { x: ox - 0.5, y: f2(yE), width: f2(W + 1), height: f2(102 - yE) }, HALL.floor, 0);
  const R = rng(40 + i), k = Math.min(1, W / 160);
  if (i === 1) {
    for (const [x, sz] of [[0.12, 26], [0.3, 20], [0.66, 30]]) P.shape(L, 'rect', { x: f2(ox + x * W), y: f2(yE - sz * k), width: f2(sz * k), height: f2(sz * k), rx: 1 }, HALL.crate);
    P.shape(L, 'rect', { x: f2(ox + 0.42 * W), y: 8, width: f2(20 * k), height: 12, rx: 2 }, '#B7C2E8');
  } else if (i === 2) {
    P.shape(L, 'rect', { x: f2(ox + 0.18 * W), y: 6, width: f2(0.5 * W), height: f2(yE * 0.42), rx: 3 }, '#9FD8FF');
    s('path', { d: `M${f2(ox + 0.26 * W)} ${f2(yE * 0.3)}a6 6 0 0 1 12 -2a5 5 0 0 1 9 3Z`, fill: PAPER }, L.f);
    P.shape(L, 'rect', { x: f2(ox + 0.6 * W), y: f2(yE - 22 * k), width: f2(14 * k), height: f2(22 * k), rx: 6 }, PINK);
  } else {
    P.shape(L, 'rect', { x: f2(ox + 0.1 * W), y: 4, width: 5, height: f2(yE - 4), rx: 2.5 }, '#FFB36B');
    P.shape(L, 'rect', { x: f2(ox + 0.1 * W), y: 12, width: f2(0.7 * W), height: 4.6, rx: 2.3 }, '#FFB36B');
    P.shape(L, 'rect', { x: f2(ox + 0.5 * W), y: f2(yE - 34 * k), width: f2(22 * k), height: f2(34 * k), rx: 1 }, HALL.dark);
  }
  for (let j = 0; j < 4; j++) s('path', { d: `M${f2(ox + R() * W)} ${f2(yE + 4 + 18 * R())}h${f2(8 + 10 * R())}`, stroke: HALL.tile, 'stroke-width': 0.5 }, L.f);
}

/**
 * A robot of the hall (sprite in L): legs, body with its light, arms, head with its visor and eyes (dots; wide when it
 * sees him; X once hit), the antenna under its helmet, the soles that show as it tips over backwards; its helmet a
 * sprite of its own over it, to fly off. set(st): x, y (feet), k, hit (s since the shot, or null), fall (0 to 1), bob,
 * alert (0 to 1, its eyes wide), down (a downed one: its helmet on the floor beside it), o (opacity).
 */
function robot(P, L) {
  const sp = sprite(L);
  const tip = s('g', {}, sp.L.f), tipL = s('g', {}, sp.L.l), B2 = { f: tip, l: tipL };
  const soles = s('g', {}, tip);
  for (const x of [-3.4, 3.4]) s('ellipse', { cx: x, cy: -0.6, rx: 2.6, ry: 1.6, fill: BOT.joint }, soles);
  for (const x of [-3.4, 3.4]) P.shape(B2, 'rect', { x: x - 2, y: -6.6, width: 4, height: 6.6, rx: 1.6 }, BOT.joint);
  for (const sd of [-1, 1]) P.shape(B2, 'rect', { x: sd * 9.4 - 1.7, y: -17, width: 3.4, height: 8.6, rx: 1.7 }, BOT.limb);
  P.shape(B2, 'rect', { x: -7.6, y: -19, width: 15.2, height: 13.4, rx: 4.2 }, BOT.body);
  s('circle', { cx: 0, cy: -12.2, r: 1.7, fill: PINK }, tip);
  P.shape(B2, 'rect', { x: -6.8, y: -31, width: 13.6, height: 12.4, rx: 4.4 }, BOT.body);
  s('rect', { x: -5.2, y: -27.4, width: 10.4, height: 5.8, rx: 2.6, fill: BOT.visor }, tip);
  const eyes = s('g', {}, tip), wide = s('g', {}, tip), xEyes = s('g', {}, tip);
  for (const x of [-2.3, 2.3]) s('ellipse', { cx: x, cy: -24.5, rx: 1.1, ry: 1.35, fill: BOT.eye }, eyes);
  for (const x of [-2.3, 2.3]) s('circle', { cx: x, cy: -24.5, r: 1.8, fill: PAPER }, wide);
  for (const x of [-2.3, 2.3]) s('circle', { cx: x, cy: -24.3, r: 0.7, fill: BOT.visor }, wide);
  for (const x of [-2.3, 2.3]) s('path', { d: `M${x - 1.25} -25.75l2.5 2.5m0-2.5l-2.5 2.5`, stroke: PINK, 'stroke-width': 0.85, 'stroke-linecap': 'round' }, xEyes);
  const ant = P.line(B2, '', 0.7);
  const antTip = s('circle', { r: 1.2, fill: YEL }, tip);
  const hel = sprite(L);
  const helFlip = { f: s('g', {}, hel.L.f), l: s('g', {}, hel.L.l) };
  P.shape(helFlip, 'path', { d: HELMET.dome }, BOT.helmet);
  s('path', { d: HELMET.stripe, fill: YEL }, helFlip.f);
  P.shape(helFlip, 'path', { d: HELMET.brim }, '#E4553A');
  return {
    set({ x, y, k, hit = null, fall = 0, bob = 0, alert = 0, down = false, o = 1 }) {
      const on = o > 0.01;
      sp.set(`translate(${f2(x)} ${f2(y - bob)}) scale(${f2(k)})`, on);
      sp.f.setAttribute('opacity', f2(o)); sp.l.setAttribute('opacity', f2(o));
      // tipping over backwards: it shortens toward its feet and rolls a little, its soles coming round to face him
      const sy = lerp(1, SHOT.fall.flat, fall);
      const tr = `rotate(${f2(-14 * fall)}) scale(1 ${f2(sy)})`;
      tip.setAttribute('transform', tr); tipL.setAttribute('transform', tr);
      soles.setAttribute('opacity', f2(clamp(fall * 1.6)));
      const hitNow = hit != null || down;
      show(eyes, !hitNow && alert < 0.5); show(wide, !hitNow && alert >= 0.5); show(xEyes, hitNow);
      // the antenna: under the helmet until it is gone, then springing out and wobbling
      const al = down ? SHOT.antenna : hit != null ? SHOT.antenna * spring(hit, 0.25, 5) : 0, wob = hit != null ? ring(hit, 0, 22, 0.25, 4) : 0;
      const ar = (wob * Math.PI) / 180, axE = Math.sin(ar) * al, ayE = -31 - Math.cos(ar) * al;
      ant.setAttribute('d', al > 0.2 ? `M0 -31L${f2(axE)} ${f2(ayE)}` : '');
      show(antTip, al > 0.2);
      if (al > 0.2) { antTip.setAttribute('cx', f2(axE)); antTip.setAttribute('cy', f2(ayE)); }
      // the helmet: on the head; popped off on the hit, up and spinning; lying beside a downed one
      if (down) hel.set(`translate(${f2(x + 13 * k)} ${f2(y - 1.2 * k)}) scale(${f2(k * 0.9)}) rotate(160)`, on);
      else if (hit == null) hel.set(`translate(${f2(x)} ${f2(y - bob + HELMET.at * k)}) scale(${f2(k)})`, on);
      else {
        const { v, g, spin, drift } = SHOT.pop, up = v * hit - 0.5 * g * hit * hit;
        hel.set(`translate(${f2(x + drift * hit * k)} ${f2(y + (HELMET.at - up) * k)}) scale(${f2(k)}) rotate(${f2(spin * hit)})`, on && hit < 0.9);
      }
      hel.f.setAttribute('opacity', f2(o)); hel.l.setAttribute('opacity', f2(o));
    },
  };
}
/** The rifle under parent (its own units, see RIFLE); returns its moving parts. The hands have a layer of their own, so that no line of the gun shows through them. */
function rifle(P, parent) {
  const L = P.layer(parent);
  const [ax, ay] = RIFLE.A, [mx, my] = RIFLE.M, len = Math.hypot(mx - ax, my - ay);
  const dx = (mx - ax) / len, dy = (my - ay) / len, nx = -dy, ny = dx;
  const at = (q, o) => [ax + dx * q * len + nx * o, ay + dy * q * len + ny * o];
  const nar = q => lerp(1, RIFLE.taper, q);
  const part = (q0, q1, o, h0, h1 = h0) => poly([at(q0, (o + h0) * nar(q0)), at(q1, (o + h1) * nar(q1)), at(q1, (o - h1) * nar(q1)), at(q0, (o - h0) * nar(q0))]);
  const g = sprite(L), hands = sprite(P.layer(parent, true));
  // the arms, from below the picture: his sleeves
  P.shape(g.L, 'path', { d: 'M-46 14L-31 14L-34 -20Q-38 -25-44 -22Z' }, RIFLE.sleeve);
  P.shape(g.L, 'path', { d: 'M-4 14L-24 14L-25 -4Q-20 -11-12 -6Z' }, RIFLE.sleeve);
  // the stock and its wrist, the receiver, the scope on its rings, the forend, the barrel, the muzzle brake
  P.shape(g.L, 'path', { d: part(-0.5, 0.04, -4.2, 7, 4.6) }, RIFLE.wood);
  P.shape(g.L, 'path', { d: part(0.09, 0.12, 3.4, 1.6) + part(0.23, 0.26, 3.4, 1.6) }, RIFLE.metal);
  P.shape(g.L, 'path', { d: part(0, 0.32, 0, 3.4, 3) }, RIFLE.metal);
  s('path', { d: part(0.02, 0.3, 1.6, 0.6), fill: RIFLE.metalL }, g.L.f);
  P.shape(g.L, 'path', { d: part(0.3, 0.57, -1.2, 3.8, 3.2) }, RIFLE.wood);
  P.shape(g.L, 'path', { d: part(0.3, 1, 0, 1.8, 1.7) }, RIFLE.metal);
  P.shape(g.L, 'path', { d: part(0.94, 1.02, 0, 2.5) }, RIFLE.metal);
  P.shape(g.L, 'path', { d: part(0.03, 0.34, 6.8, 2.3) }, RIFLE.scope);
  P.shape(g.L, 'path', { d: part(-0.03, 0.06, 6.8, 3.5, 2.5) }, RIFLE.scope);
  P.shape(g.L, 'path', { d: part(0.28, 0.37, 6.8, 2.5, 3.5) }, RIFLE.scope);
  const lens = at(0.37, 6.8 * nar(0.37));
  s('ellipse', { cx: f2(lens[0]), cy: f2(lens[1]), rx: 1.1, ry: 2.6, fill: RIFLE.lens, transform: `rotate(${f2((Math.atan2(dy, dx) * 180) / Math.PI)} ${f2(lens[0])} ${f2(lens[1])})` }, g.L.f);
  s('path', { d: part(0.05, 0.3, 7.8, 0.5), fill: '#4E558C' }, g.L.f);
  // his sleeves' cuffs, then his hands: the right on the grip, the left under the forend (round mitts in his green, no
  // finger)
  for (const d of ['M-34 -20Q-38 -25-44 -22', 'M-25 -4Q-20 -11-12 -6']) s('path', { d, fill: 'none', stroke: RIFLE.cuff, 'stroke-width': 1.6, 'stroke-linecap': 'round' }, g.L.f);
  for (const [hx, hy, rx, ry] of [[-41, -24.4, 4.8, 3.9], [-19.5, -9, 5.4, 4.6]]) P.shape(hands.L, 'ellipse', { cx: hx, cy: hy, rx, ry, transform: `rotate(-28 ${hx} ${hy})` }, PAWN.tuan);
  // the bolt: its handle out of the receiver and down, the knob (it slides back and forth after a shot)
  const bolt = sprite(P.layer(parent, true));
  const b0 = at(0.12, -3.2 * nar(0.12));
  P.shape(bolt.L, 'path', { d: `M${f2(b0[0] - 0.8)} ${f2(b0[1] - 0.6)}L${f2(b0[0] + 3.4)} ${f2(b0[1] + 4.4)}L${f2(b0[0] + 2.2)} ${f2(b0[1] + 5.2)}L${f2(b0[0] - 1.8)} ${f2(b0[1] + 0.6)}Z` }, RIFLE.metal);
  P.shape(bolt.L, 'circle', { cx: f2(b0[0] + 3.4), cy: f2(b0[1] + 5.4), r: 2.2 }, RIFLE.metalL);
  return { g, hands, bolt, A: RIFLE.A, d: [dx, dy], n: [nx, ny], muzzle: at(1.04, 0) };
}

/** His shooter in a w × hh svg; while film time is in one of `lift` its kill emblem is out of it (killEmblem). */
export function shooterPic(svg, w, hh, L, { lift = [], inset = 0, close = false } = {}) {
  const u = hh / 100, W = w / u, small = w < 420 && !close;
  const G = hallGeom(W), cx = G.cx;
  const P = printer(svg, small ? 0.8 : 0.5);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  const clip = P.clip(c => s('rect', { x: -0.5, y: -0.5, width: f2(W + 1), height: 101 }, c));
  const view = s('g', { 'clip-path': clip }, root);
  // the world, which the aim sways and the 360 turns: the strip of the hall's sides, the front with its robots first
  // (behind it the same sky, walls and floor, for the moment he steps out of the arch and the scene is a little short)
  for (const [y0, y1, fill] of [[-1, 12, HALL.sky], [12, G.yE, HALL.wall], [G.bandE[0], G.bandE[1], TEAL], [G.yE, 101, HALL.floor]]) s('rect', { x: -1, y: f2(y0), width: f2(W + 2), height: f2(y1 - y0), fill }, view);
  const world = s('g', {}, view);
  const strip = s('g', {}, world);
  const blurId = P.uid(), blurF = s('filter', { id: blurId, x: '-10%', y: '-5%', width: '120%', height: '110%' }, P.defs);
  const blur = s('feGaussianBlur', { stdDeviation: '0 0' }, blurF);
  const front = s('g', {}, strip);
  hallFront(P, front, G, 0, small);
  const sc = Math.min(1, W / 160);
  const backCr = P.layer(front);
  crate(P, backCr, G, 0, cx + 38 * sc, 58, 15 * sc, 13 * sc, 0.9);
  const robL = P.layer(front, true);
  const depthK = y => (y - HALL.vy) / (SHOT.near - HALL.vy), tk = depthK(SHOT.feet);
  const downed = DOWNED.map(([dx, fy]) => ({ r: robot(P, robL), x: cx + dx * sc, y: fy, k: depthK(fy) }));
  const spike = charge(P, robL);
  const targets = [robot(P, robL), robot(P, robL)];
  const ice = wall(P, front, small);
  const hen = small ? null : chicken(P, s('g', {}, front));
  const fx = s('g', {}, front);
  const frontCr = P.layer(front);
  crate(P, frontCr, G, 0, cx - 78 * sc, 74, 26 * sc, 30, 0.84, true);
  crate(P, frontCr, G, 0, cx - 74 * sc, 58.5, 18 * sc, 13.5, 0.88, true);
  // the strip round the hall: its three other sides, then the front again and the first side once more, so that any
  // view along a full turn and a little more is covered
  const sides = s('g', {}, strip);
  for (const [i, ox] of [[1, W], [2, 2 * W], [3, 3 * W], [1, 5 * W]]) hallSide(P, sides, G, ox, i);
  const front2 = s('g', {}, sides);
  hallFront(P, front2, G, 4 * W, small);
  // dizzy stars over the downed, the PING star, the "!" when it sees him
  const dizzy = downed.map(() => Array.from({ length: 3 }, () => s('path', { d: starD(1.4, 0.6, 4), fill: YEL, stroke: BLUE, 'stroke-width': 0.25 }, fx)));
  const ping = s('g', {}, fx);
  s('path', { d: starD(10.5, 6.2, 10), fill: MIS, transform: 'translate(0.9 0.8)' }, ping);
  s('path', { d: starD(10.5, 6.2, 10), fill: YEL, stroke: BLUE, 'stroke-width': 0.6, 'stroke-linejoin': 'round' }, ping);
  gameWord(ping, L.game.ping, 4.8, { font: F.brand, fill: BLUE, edge: PAPER }).setAttribute('transform', 'rotate(-8)');
  const alertG = s('g', {}, fx);
  s('path', { d: 'M-3.4 -9.4h6.8a2 2 0 0 1 2 2v8.2a2 2 0 0 1-2 2h-1.8l-1.6 2.4-1.6-2.4h-1.8a2 2 0 0 1-2-2v-8.2a2 2 0 0 1 2-2Z', fill: PAPER, stroke: BLUE, 'stroke-width': 0.6 }, alertG);
  s('path', { d: 'M-0.9 -7.4h1.8l-0.4 5.2h-1Z', fill: PINK }, alertG);
  s('circle', { cx: 0, cy: 0.1, r: 1, fill: PINK }, alertG);
  // the view model and its fire
  const dusk = s('rect', { x: -1, y: -1, width: f2(W + 2), height: 102, fill: HALL.dark }, view);
  const vk = clamp(W / 160, 0.36, 1.1);
  const gun = rifle(P, view), blade = knife(P, view), cast = caster(P, view);
  const tracer = s('path', { d: '', fill: 'none', stroke: PAPER, 'stroke-width': 0.9, 'stroke-linecap': 'round' }, view);
  const muzzle = s('g', {}, view);
  s('path', { d: starD(8, 3, 7), fill: YEL, stroke: PINK, 'stroke-width': 0.7, 'stroke-linejoin': 'round' }, muzzle);
  s('path', { d: starD(3.6, 1.6, 7, 0), fill: PAPER }, muzzle);
  // the HUD: speed lines in the 360, the crosshair, the hit marker, the kill feed, the kill emblem
  const hud = s('g', {}, view);
  const R = rng(57);
  const speed = Array.from({ length: WHIP.lines }, () => ({ el: s('path', { d: '', stroke: PAPER, 'stroke-width': 0.8, 'stroke-linecap': 'round' }, hud), y: 8 + 84 * R(), x: R(), len: 0.25 + 0.35 * R() }));
  const cross = s('g', { transform: `translate(${f2(cx)} ${SHOT.aim})` }, hud);
  for (const [sw, col] of [[1.8, BLUE], [0.85, PAPER]]) s('path', { d: 'M0 -1.8v-2.8M0 1.8v2.8M-1.8 0h-2.8M1.8 0h2.8', stroke: col, 'stroke-width': sw, 'stroke-linecap': 'round' }, cross);
  s('circle', { r: 0.55, fill: PINK }, cross);
  const hit = s('g', {}, hud);
  for (const [sw, col] of [[2.4, BLUE], [1.25, PAPER]]) s('path', { d: 'M-2.4 -2.4l-3.2 -3.2M2.4 -2.4l3.2 -3.2M-2.4 2.4l-3.2 3.2M2.4 2.4l3.2 3.2', stroke: col, 'stroke-width': sw, 'stroke-linecap': 'round' }, hit);
  const fk = clamp(W / 160, 0.45, 1), feed = SHOT.feed;
  const feedLines = Array.from({ length: 5 }, () => {
    const g = s('g', {}, hud);
    const bar = s('rect', { x: -feed.w, y: -feed.h / 2, width: feed.w, height: feed.h, rx: 1.3, fill: HALL.dark, opacity: 0.84 }, g);
    const ink = s('g', {}, g);
    // a rifle; a headshot (a robot's head under a crosshair); the robot's face
    s('path', { d: 'M-31 -0.5L-26.6 -0.8L-26 -1.9H-22.6L-22.2 -0.8H-19.2V0.1L-22.8 0.4L-23.9 2H-25.3L-24.9 0.5L-31 0.8Z', fill: 'currentColor' }, ink);
    s('rect', { x: -26.4, y: -2.9, width: 3.6, height: 1, rx: 0.5, fill: 'currentColor' }, ink);
    s('rect', { x: -17.4, y: -1.8, width: 4.4, height: 3.8, rx: 1.3, fill: 'currentColor' }, ink);
    s('circle', { cx: -15.2, cy: 0.1, r: 2.5, fill: 'none', stroke: PINK, 'stroke-width': 0.6 }, ink);
    s('path', { d: 'M-15.2 -3v1.6M-15.2 1.6v1.6M-18.1 0.1h1.6M-13.9 0.1h1.6', stroke: PINK, 'stroke-width': 0.5 }, ink);
    s('path', { d: 'M-9.2 -0.6C-9.2 -2.6-8.1 -3.2-6.6 -3.2C-5.1 -3.2-4 -2.6-4 -0.6Z', fill: BOT.helmet }, ink);
    s('rect', { x: -8.8, y: -0.8, width: 4.4, height: 3.4, rx: 1.1, fill: BOT.body }, ink);
    s('rect', { x: -8.2, y: 0.1, width: 3.2, height: 1.4, rx: 0.6, fill: BOT.visor }, ink);
    return { g, bar, ink };
  });
  const emblem = killEmblem(hud, lift);
  const round = roundHud(P, hud, W, { inset, detail: !small });
  /** How much is still to turn at t (strip units: four sides a turn; past zero, the settle). */
  const whipAt = t => {
    if (t < T.cuts[1]) return 0;
    if (t >= READY) return -ring(t, READY, ...WHIP.settle);
    return 4 * W * WHIP.turns * (1 - E.out3(clamp((t - T.cuts[1]) / (READY - T.cuts[1]))));
  };
  return {
    set(t, bt = t) {
      P.step(bt);
      // the 360: the strip slides by what is still to turn, smeared by its speed; level all the way round
      const off = whipAt(t), vel = Math.abs(off - whipAt(t - 1 / 60));
      const turning = t >= T.cuts[1] && t < READY + 0.05;
      show(sides, turning);
      const sx = Math.min(WHIP.blurMax, vel * WHIP.blur);
      if (sx > 0.3) { blur.setAttribute('stdDeviation', `${f2(sx)} 0`); strip.setAttribute('filter', `url(#${blurId})`); }
      else strip.removeAttribute('filter');
      // the aim: a breath that settles onto the head at each kill (and from the stop on); a kick up on the shot
      const kl = lastOf(KILLS, t), kn = KILLS.find(k => k > t), ki = kl == null ? -1 : KILLS.indexOf(kl);
      const near = Math.min(KILLS.reduce((m, k) => Math.min(m, Math.abs(t - k)), 9), t >= READY && t < T.payoff ? 0 : 9);
      const a = clamp((near - 0.1) / 0.4), kick = kl == null || kl < 0 ? 0 : bump(t, kl, 0.16);
      const ax = 0.9 * Math.sin(t * 1.3) * a, ay = 0.6 * Math.sin(t * 1.7 + 1) * a + 1.4 * kick;
      strip.setAttribute('transform', `translate(${f2(-off)} 0)`);
      // (the run with the knife out: the hall comes at him, the arch, the site again)
      const run = runAt(t), hold = 1 - knifeK(t);
      world.setAttribute('transform', `translate(${f2(ax + cx)} ${f2(ay + 45 + 1.6 * run.bob)}) scale(${f2(run.k)}) translate(${f2(-cx)} -45)`);
      show(dusk, run.dark > 0); if (run.dark > 0) dusk.setAttribute('opacity', f2(run.dark));
      spike.set(t, cx - 45 * sc, 66.5, 0.95 * Math.max(sc, 0.6)); ice.set(t, cx, 80, Math.max(0.62, sc)); blade.set(t, W, vk); cast.set(t, W, vk, cx, 78);
      hen?.set(t, cx + 19 * sc, 89, 0.86);
      round.set(t);
      // the robots: the last kill's, hit and tipping over; the next one walking out of the doorway into the crosshair
      // (the opening's fifth already standing there, seeing him once the view stops on it)
      // (a streak's robots and its feed leave as the next streak begins)
      const st = streakOf(t), dt = kl == null ? 9 : t - kl;
      const fade = st + 1 < KILL_STREAKS.length ? 1 - clamp((t - (KILL_STREAKS[st + 1] - 0.25)) / 0.25) : 1;
      const walkFrom = kn == null ? 99 : kn === T.payoff ? -99 : kn - 0.12 - SHOT.walk;
      if (ki >= 0) {
        const fq = E.in2(clamp((dt - SHOT.fall.at) / SHOT.fall.d)), land = ring(t, kl + SHOT.fall.at + SHOT.fall.d, 0.12, 0.3, 4);
        const gone = kn == null ? 1 : 1 - clamp((t - walkFrom - 0.05) / SHOT.gone);
        targets[ki % 2].set({ x: cx, y: SHOT.feet, k: tk, hit: dt, fall: clamp(fq + land), o: kl >= 0 && kl >= KILL_STREAKS[st] ? Math.min(gone, fade) : 0 });
      }
      const nt = targets[(ki + 1) % 2];
      if (kn == null || t < walkFrom) nt.set({ x: cx, y: SHOT.feet, k: tk, o: 0 });
      else {
        const wq = kn === T.payoff ? 1 : E.out2(clamp((t - walkFrom) / SHOT.walk)), fy = lerp(HALL.bot, SHOT.feet, wq);
        const alert = kn === T.payoff ? clamp((t - READY - 0.1) / 0.06) : 0;
        nt.set({ x: cx, y: fy, k: depthK(fy), bob: wq < 1 ? 1.2 * Math.abs(Math.sin(wq * Math.PI * 4)) : 0, alert });
      }
      // the four the opening's streak downed, lying about with stars over them, gone with its feed
      const dOn = st === 0 ? fade : 0;
      downed.forEach(({ r, x, y, k }, i) => {
        r.set({ x, y, k, fall: 1, down: true, o: dOn });
        dizzy[i].forEach((e, j) => {
          show(e, dOn > 0 && !small);
          if (dOn > 0 && !small) { const ang = t * 5 + (j * 2 * Math.PI) / 3 + i; e.setAttribute('transform', `translate(${f2(x + Math.cos(ang) * 5 * k)} ${f2(y - 12 * k + Math.sin(ang) * 1.5 * k)}) scale(${f2(k)})`); }
        });
      });
      // the alert over the opening's fifth, from the stop to the shot
      const aq = t >= READY + 0.1 && t < T.payoff ? spring(t - READY - 0.1, 0.4, 4) : 0;
      show(alertG, aq > 0.01);
      if (aq > 0.01) alertG.setAttribute('transform', `translate(${f2(cx + 9 * tk)} ${f2(SHOT.feet - 41 * tk)}) scale(${f2(aq * tk)})`);
      // PING: where the helmet was hit, popping and standing a moment
      const pq = kl != null && kl >= 0 ? dt : 9, [p0, p1, p2] = SHOT.ping;
      show(ping, pq >= 0 && pq < p2);
      if (pq >= 0 && pq < p2) {
        const k = pq < p0 ? E.out2(pq / p0) * 1.15 : pq < p1 ? 1 + 0.15 * (1 - clamp((pq - p0) / 0.08)) : 1 - E.in2((pq - p1) / (p2 - p1));
        ping.setAttribute('transform', `translate(${f2(cx + 6)} ${f2(SHOT.aim - 6 - 10 * pq)}) rotate(${f2(-6 + 20 * pq)}) scale(${f2(k)})`);
      }
      // the rifle: its sway in the 360 (it lags the turn), its recoil on the shot, the bolt worked after it
      const lag = Math.min(1, vel / 40), [rdx, rdy] = gun.d;
      const back = RIFLE.kick[0] * kick, climb = RIFLE.kick[1] * kick;
      const held = `translate(${f2(W + 5 * lag + 14 * (1 - hold))} ${f2(100 + 1.5 * Math.sin(t * 2.2) * a + 62 * vk * (1 - hold))}) scale(${f2(vk)}) translate(${f2(-rdx * back)} ${f2(-rdy * back)}) rotate(${f2(climb + 4 * lag)} ${RIFLE.A[0]} ${RIFLE.A[1]})`;
      gun.g.set(held); gun.hands.set(held);
      const bq = kl == null || kl < 0 ? 0 : bump(t, kl + RIFLE.bolt[0], RIFLE.bolt[1]);
      gun.bolt.set(`translate(${f2(W + 5 * lag + 14 * (1 - hold))} ${f2(100 + 1.5 * Math.sin(t * 2.2) * a + 62 * vk * (1 - hold))}) scale(${f2(vk)}) translate(${f2(-rdx * back - rdx * 3.2 * bq + gun.n[0] * 1.4 * bq)} ${f2(-rdy * back - rdy * 3.2 * bq + gun.n[1] * 1.4 * bq)}) rotate(${f2(climb + 4 * lag)} ${RIFLE.A[0]} ${RIFLE.A[1]})`);
      const mx = W + vk * gun.muzzle[0], my = 100 + vk * gun.muzzle[1];
      const mq = kl == null || kl < 0 ? 9 : dt / SHOT.flash;
      show(muzzle, mq >= 0 && mq < 1);
      if (mq >= 0 && mq < 1) muzzle.setAttribute('transform', `translate(${f2(mx)} ${f2(my - 2.4 * kick)}) rotate(${f2(37 * ki)}) scale(${f2(vk * (1.25 - 0.5 * mq))})`);
      const tq = kl == null || kl < 0 ? 9 : dt / SHOT.tracer;
      tracer.setAttribute('d', tq >= 0 && tq < 1 ? `M${f2(lerp(mx, cx, 0.35 * tq))} ${f2(lerp(my, SHOT.aim, 0.35 * tq))}L${f2(cx)} ${SHOT.aim}` : '');
      tracer.setAttribute('opacity', f2(1 - tq));
      // speed lines across the view in the 360
      speed.forEach(({ el, y, x, len }) => {
        const k = clamp((vel - 6) / 40);
        if (k <= 0) { el.setAttribute('d', ''); return; }
        const x0 = (((x * 1.6 + t * 9) % 1.6) - 0.3) * W;
        el.setAttribute('d', `M${f2(x0)} ${f2(y)}h${f2(len * W * k)}`); el.setAttribute('opacity', f2(0.75 * k));
      });
      // the hit marker on the crosshair
      const hq = kl == null || kl < 0 ? 9 : dt / SHOT.hit;
      show(hit, hq >= 0 && hq < 1);
      if (hq >= 0 && hq < 1) { hit.setAttribute('transform', `translate(${f2(cx)} ${SHOT.aim}) scale(${f2(1.35 - 0.35 * E.out2(hq))})`); hit.setAttribute('opacity', f2(1 - hq * hq)); }
      // the kill feed: this streak's lines, the newest dropping in at the bottom; a streak's fifth flashing gold
      const lines = KILLS.filter(k => k <= t && k >= KILL_STREAKS[st]);
      feedLines.forEach(({ g, bar, ink }, i) => {
        const k = lines[i];
        show(g, k != null && fade > 0);
        if (k == null) return;
        const q = clamp((t - k) / 0.14), gold = i === 4;
        g.setAttribute('transform', `translate(${f2(W - 11 * fk + 6 * (1 - E.out2(q)))} ${f2(feed.y + inset + (small ? 0 : 2) + i * feed.gap * fk)}) scale(${f2(fk * (1 + (gold ? 0.25 : 0.12) * (1 - q)))})`);
        g.setAttribute('opacity', f2(E.out2(q) * fade));
        const flash = gold ? 0.5 + 0.5 * Math.cos((t - k) * 26) : 0;
        bar.setAttribute('fill', gold ? (t - k < 0.7 && flash > 0.5 ? '#FFE88A' : feed.gold) : HALL.dark);
        bar.setAttribute('opacity', gold ? '1' : '0.84');
        ink.setAttribute('color', gold ? BLUE : PAPER);
      });
      // the kill emblem: the streak's count at the bottom centre
      emblem.set(t, cx, bt);
    },
  };
}

/** The picture a share shows, by name, in a w × hh svg (L: the film's words). */
export const PICS = { shooter: shooterPic, fight: fightPic, draw: drawPic, pier: pierPic };
