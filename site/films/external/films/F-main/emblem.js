// F-main · a streak's fifth, big: on the opening's headshot (T.payoff) and on the live one (T.fifth) the kill emblem
// springs out of the game's picture, from where it stands at the bottom of it, to about a third of the frame's height
// in front of everything (a shooter's kill banner grows with the multi-kill; ours is games.js's emblem, nobody's): the
// whole ring flashing gold, a burst of rays, one shock ring, the skull bouncing. It holds, then goes back into the
// picture, which kept its place empty (games.js, EMBLEM_OUT). In the opening it springs up in place at the frame's
// bottom centre under the headshot, one column with the hit on top, and the frame behind dims a little through the hit
// stop; in the live fifth it bursts out of the shared shooter on the wall, under the target's head. Screen px; every
// frame a function of film time.
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, spring } from '../S-kit/kit.js';
import { KILL_EMBLEM, EMBLEM_OUT, TARGET_CHIN, emblemArt, emblemGold, skullBounce, streakAt } from './games.js';
import { T } from './story.js';
import { BLUE, PINK, YEL, frameSvg } from './look.js';
import { lapEmblem, held } from './room.js';

const f2 = v => (+v).toFixed(2);
/**
 * The big emblem (emblem units, as games.js draws it): its size (screen px a unit: its plate a third of the frame's
 * height), its line; its spring out of the picture (damping, Hz: there within a few frames, a little over); the rays
 * (radius from, to, s; the blue's and the yellow's widths; their directions, degrees clockwise from the top, none up
 * into the hit over it); the shock ring (radius from, to, s; its width); where it stands: in the opening its plate's
 * lowest point on the frame (screen px), in the live fifth its plate's top this far under the target's head (screen px).
 */
const BIG = {
  k: 20, line: 0.45, spring: [0.55, 6], rays: [10.2, 13.6, 0.45, 1.3, 0.65], rayAt: [54, 90, 126, 162, 198, 234, 270, 306],
  shock: [9.4, 22, 0.42, 1.2], foot: 1052, under: 20,
};
/** Rays round a centre from radius a out to b, at BIG.rayAt. */
const raysD = (a, b) => BIG.rayAt.map(d => { const r = (d * Math.PI) / 180, x = Math.sin(r), y = -Math.cos(r); return `M${f2(x * a)} ${f2(y * a)}L${f2(x * b)} ${f2(y * b)}`; }).join('');
/** The hit stop's dim behind it: how deep at the frame's edges (the middle, where the hit and the emblem are, stays), in and out (s). */
const VEIL = { bg: 'radial-gradient(ellipse 520px 760px at 50% 64%, rgba(27,31,64,0) 52%, rgba(27,31,64,.34) 100%)', in: 0.06, out: 0.12 };

/** The layer over the room (screen px): the dim and the big emblem; room.tileEmblem finds the shared shooter's. */
export function emblemLayer(root, room) {
  const veil = h('div', { class: 'abs' }, root);
  Object.assign(veil.style, { left: '0px', top: '0px', width: '1920px', height: '1080px', background: VEIL.bg, pointerEvents: 'none' });
  const svg = frameSvg(root, 'pointer-events:none');
  const g = s('g', {}, svg);
  const shock = s('circle', { r: 1, fill: 'none', stroke: PINK }, g);
  const rays = [[BIG.rays[3], BLUE], [BIG.rays[4], YEL]].map(([w, col]) => s('path', { d: '', fill: 'none', stroke: col, 'stroke-width': w, 'stroke-linecap': 'round' }, g));
  const art = emblemArt(g, BIG.line);
  // where it rests in its picture at t ([x, y, screen px an emblem unit]) and on whose clock that picture runs; where it
  // stands big, from where it rested on its fifth
  const KE = KILL_EMBLEM, R = KE.disc[0] * BIG.k;
  const moments = [
    { out: EMBLEM_OUT.open, rest: lapEmblem, clock: held, big: ([x]) => [x, BIG.foot - R] },
    { out: EMBLEM_OUT.live, rest: t => room.tileEmblem(t), clock: t => t, big: ([x, y, k]) => [x, y + (TARGET_CHIN - KE.y) * k / KE.k + BIG.under + R] },
  ];
  return t => {
    const vk = Math.min(E.out2(prog(T.payoff, T.payoff + VEIL.in, t)), 1 - E.in2(prog(T.hold, T.hold + VEIL.out, t)));
    veil.style.display = vk > 0 ? '' : 'none';
    if (vk > 0) veil.style.opacity = f2(vk);
    const m = moments.find(({ out }) => t >= out[0] && t < out[2]);
    svg.style.display = m ? '' : 'none';
    if (!m) return;
    const [a, b, c] = m.out, u = t - a, r0 = m.rest(a), big = m.big(r0);
    let x, y, k, tone, sk, o = 1;
    if (t < b) {
      // out: springing from where it rested to its place, flashing gold
      const q = spring(u, ...BIG.spring);
      x = lerp(r0[0], big[0], q); y = lerp(r0[1], big[1], q); k = lerp(r0[2], BIG.k, q);
      tone = emblemGold(u); sk = skullBounce(u);
    } else {
      // back into its picture, where it is now, in the picture's own tone (its game's clock)
      const q = E.io2(clamp((t - b) / (c - b))), r = m.rest(t), ug = m.clock(t) - a;
      x = lerp(big[0], r[0], q); y = lerp(big[1], r[1], q); k = lerp(BIG.k, r[2], q);
      tone = ug < KE.gold[0] ? emblemGold(ug) : PINK; sk = skullBounce(ug);
      o = 1 - E.in2(clamp((ug - KE.gold[0]) / KE.out));
    }
    g.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) scale(${f2(k)})`);
    g.setAttribute('opacity', f2(o));
    art.paint(t, streakAt(a).ks, tone, sk);
    const [r0r, r1r, rd] = BIG.rays, rq = u / rd;
    for (const ray of rays) {
      ray.style.display = rq < 1 ? '' : 'none';
      if (rq < 1) { const ra = lerp(r0r, r1r, E.out2(rq)); ray.setAttribute('d', raysD(ra, ra + 4 * (1 - rq))); ray.setAttribute('opacity', f2(1 - rq * rq)); }
    }
    const [s0, s1, sd, sw] = BIG.shock, sq = u / sd;
    shock.style.display = sq < 1 ? '' : 'none';
    if (sq < 1) { shock.setAttribute('r', f2(lerp(s0, s1, E.out3(sq)))); shock.setAttribute('stroke-width', f2(sw * (1 - sq))); }
  };
}
