// F-main · the pictures inside the screens: the earlier runner game (the style films F-a still draw it; F-main draws
// the one game of game.js, whose run script this runner reads), and what the friends share besides the game, raised
// to the game's finish: 大聪明 on his camera at home, 阿点's drawing app with Piika
// drawn live, 小圆's stacking game, the cat cartoon the room watches together, and 阿团's desktop. They are printed as
// game.js prints the game (pale tints a little off register over a paper knockout, a blue line that boils eight times
// a second, a highlight and a shadow tone, small constant life), each in its own units, and drop detail on the small
// couch screens. No real title, character, app or system; no words inside a picture (numbers only). Every frame a
// pure function of film time (engine/ENGINE.md).
import { s } from '../../engine/core.js';
import { clamp, lerp, E, spring, ring, rng, TAU, blinkAt, landSq } from '../S-kit/kit.js';
import { CASTC } from '../S-kit/cast.js';
import { T, B } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F } from './look.js';
import { V, stopped, COINS, JUMPS, GAPS, SPIKES, LEAPS, HOPS } from './game.js';

const f2 = v => (+v).toFixed(2);
const star = (r1, r2, n = 5) => {
  let d = '';
  for (let i = 0; i < n * 2; i++) { const a = (i * Math.PI) / n - Math.PI / 2, r = i % 2 ? r2 : r1; d += (i ? 'L' : 'M') + f2(Math.cos(a) * r) + ' ' + f2(Math.sin(a) * r); }
  return d + 'Z';
};
const arc4 = q => (q <= 0 || q >= 1 ? 0 : 4 * q * (1 - q));
const CONF = ['#FF5A5F', '#FFD23F', '#4D7CFE', '#3CC47C', '#FF8A3D', '#B57CEB'];

/** The hero: a round red-orange blob with big eyes and a sprout (the shared game's hero since round five). */
function heroShape(g, u) {
  const body = s('g', {}, g);
  s('ellipse', { cx: 0, cy: -6 * u, rx: 6.4 * u, ry: 6 * u, fill: '#FF6A3D' }, body);
  s('ellipse', { cx: -2 * u, cy: -8.2 * u, rx: 2.4 * u, ry: 1.4 * u, fill: '#FFB08F', transform: `rotate(-24 ${-2 * u} ${-8.2 * u})` }, body);
  const eyes = s('g', {}, body);
  s('circle', { cx: 1.6 * u, cy: -7 * u, r: 1.25 * u, fill: '#231A2E' }, eyes);
  s('circle', { cx: 4.4 * u, cy: -7 * u, r: 1.25 * u, fill: '#231A2E' }, eyes);
  const xs = s('path', { d: `M${0.6 * u} ${-8 * u}l${2 * u} ${2 * u}m${-2 * u} 0l${2 * u} ${-2 * u}M${3.4 * u} ${-8 * u}l${2 * u} ${2 * u}m${-2 * u} 0l${2 * u} ${-2 * u}`, stroke: '#231A2E', 'stroke-width': 0.8 * u, 'stroke-linecap': 'round' }, body);
  s('path', { d: `M0 ${-12 * u}q-1 ${-3 * u} 2 ${-4 * u}q0 ${2.6 * u} -2 ${4 * u}`, fill: '#4CC46E' }, body);
  return { body, eyes, xs };
}
function coinShape(g, u) {
  const c = s('g', {}, g);
  s('ellipse', { rx: 3.4 * u, ry: 4 * u, fill: '#FFD23F', stroke: '#E0A100', 'stroke-width': 0.9 * u }, c);
  s('rect', { x: -0.8 * u, y: -2.1 * u, width: 1.6 * u, height: 4.2 * u, rx: 0.8 * u, fill: '#FFF1A8' }, c);
  return c;
}
function popShape(g, u) {
  const p = s('g', {}, g);
  for (let k = 0; k < 6; k++) s('path', { d: star(2.2 * u, 0.9 * u, 4), fill: '#FFF7B0', transform: `rotate(${k * 60}) translate(0 ${-6 * u})` }, p);
  return p;
}
/** n confetti pieces bursting from (x, y) at t0 (closed form). */
function confetti(g, u, n, seed) {
  const R = rng(seed);
  const parts = Array.from({ length: n }, (_, i) => ({ a: -Math.PI / 2 + (R() - 0.5) * 2.6, v: 40 + R() * 50, w: (R() - 0.5) * 900, c: CONF[i % CONF.length], k: 0.7 + R() * 0.6 }));
  const els = parts.map(p => s('rect', { x: -1.2 * u, y: -0.7 * u, width: 2.4 * u * p.k, height: 1.4 * u, fill: p.c }, g));
  return (t, t0, x, y) => {
    const tau = t - t0, on = tau >= 0 && tau < 1.6;
    g.style.display = on ? '' : 'none';
    if (!on) return;
    parts.forEach((p, i) => {
      const d = (1 - Math.exp(-3 * tau)) / 3;
      const px = x + Math.cos(p.a) * p.v * u * d, py = y + Math.sin(p.a) * p.v * u * d + 30 * u * tau * tau;
      els[i].setAttribute('transform', `translate(${f2(px)} ${f2(py)}) rotate(${f2(p.w * tau)})`);
      els[i].setAttribute('opacity', f2(1 - clamp((tau - 1.1) / 0.5)));
    });
  };
}

// ---------------------------------------------------------------- the runner's script (game.js owns it)
const leaps = LEAPS;

/**
 * The host's game in a w × h picture. set(t) draws film time t: the opening leap, the run (coins on the beats, the
 * delay beat's gap, ball, spikes and big cannon), the hard level, the stop's leap, the poster's goal.
 */
export function runner(svg, w, hh) {
  const u = hh / 100, gy = 84 * u, HX = 0.3 * w;
  const g = s('g', {}, svg);
  s('rect', { width: w, height: hh, fill: '#6FD0FF' }, g);
  const sun = s('circle', { cx: w * 0.86, cy: 17 * u, r: 8 * u, fill: '#FFE45C' }, g);
  const clouds = s('g', {}, g);
  for (const [cx, cy, k] of [[0.1, 0.18, 1], [0.45, 0.1, 0.8], [0.72, 0.24, 0.7], [1.1, 0.15, 0.9], [1.45, 0.22, 0.8]]) {
    const c = s('g', { transform: `translate(${f2(w * cx)} ${f2(hh * cy)}) scale(${k})` }, clouds);
    for (const [x, y, r] of [[0, 0, 6], [7, -3, 7.5], [15, 0, 5.5]]) s('circle', { cx: x * u, cy: y * u, r: r * u, fill: '#fff' }, c);
    s('rect', { x: -4 * u, y: 0, width: 23 * u, height: 5.5 * u, rx: 2.75 * u, fill: '#fff' }, c);
  }
  const hills = s('path', { d: '', fill: '#55C77E' }, g);
  const ground = s('g', {}, g);
  const groundTop = s('rect', { y: gy, width: w, height: hh - gy, fill: '#3E9B5C' }, ground);
  s('rect', { y: gy, width: w, height: 3.2 * u, fill: '#7FE08F' }, ground);
  const pits = s('g', {}, g);
  const pitEls = Array.from({ length: 3 }, () => s('rect', { y: gy - 0.5 * u, width: 1, height: hh - gy + 1 * u, fill: '#233A63' }, pits));
  const spikes = s('g', {}, g);
  const spikeEl = s('path', { d: '', fill: '#EEF2FF', stroke: '#5A6488', 'stroke-width': 0.7 * u }, spikes);
  // leap scenery: the far platform with the goal flag
  const flagG = s('g', {}, g);
  s('rect', { x: -0.5 * u, y: -24 * u, width: 1 * u, height: 24 * u, fill: '#FFFFFF' }, flagG);
  const flag = s('path', { d: `M0.5 0h${10 * u}l${-3 * u} ${3.5 * u} ${3 * u} ${3.5 * u}H0.5Z`, fill: '#FF5A5F' }, flagG);
  const coinsG = s('g', {}, g);
  const coinEls = Array.from({ length: 6 }, () => coinShape(coinsG, u));
  const popEls = Array.from({ length: coinEls.length }, () => popShape(g, u));
  // the small ball (duck) and the big cannon
  const ball = s('circle', { r: 3.2 * u, fill: '#2A2D40' }, g);
  const cannon = s('g', {}, g);
  const barrel = s('g', {}, cannon);
  s('rect', { x: -22 * u, y: -9 * u, width: 22 * u, height: 12 * u, rx: 5 * u, fill: '#3B3F58' }, barrel);
  s('rect', { x: -24 * u, y: -10 * u, width: 4 * u, height: 14 * u, rx: 1.5 * u, fill: '#2A2D40' }, barrel);
  s('circle', { cx: 0, cy: 3 * u, r: 7 * u, fill: '#555A78' }, cannon);
  s('circle', { cx: 0, cy: 3 * u, r: 2.6 * u, fill: '#2A2D40' }, cannon);
  const fuse = s('path', { d: star(3 * u, 1.2 * u, 5), fill: '#FFD23F' }, cannon);
  const bigBall = s('g', {}, g);
  for (let i = 0; i < 4; i++) s('rect', { x: 6 * u + i * 9 * u, y: -1.5 * u + (i % 2) * 3 * u, width: 7 * u, height: 1.2 * u, rx: 0.6 * u, fill: '#FFFFFF', opacity: 0.85 }, bigBall);
  s('circle', { r: 9 * u, fill: '#2A2D40' }, bigBall);
  s('circle', { cx: -3 * u, cy: -3 * u, r: 2.4 * u, fill: '#555A78' }, bigBall);
  const flash = s('circle', { r: 1, fill: 'none', stroke: '#FFFFFF', 'stroke-width': 3 * u }, g);
  // the hero
  const heroG = s('g', {}, g);
  const hero = heroShape(heroG, u);
  const crosses = s('g', {}, g);
  const xEls = [0, 1].map(() => s('path', { d: `M${-3 * u} ${-3 * u}l${6 * u} ${6 * u}m${-6 * u} 0l${6 * u} ${-6 * u}`, stroke: '#FF3B4E', 'stroke-width': 2.2 * u, 'stroke-linecap': 'round' }, crosses));
  const sweat = s('path', { d: `M0 0q${1.6 * u} ${2.4 * u} 0 ${3.4 * u}q${-1.6 * u} ${-1 * u} 0 ${-3.4 * u}Z`, fill: '#BFE8FF' }, g);
  const burst = confetti(s('g', {}, g), u, 26, 5);
  const burst2 = confetti(s('g', {}, g), u, 26, 9);

  const pitRect = (el, x0, x1) => { el.style.display = ''; el.setAttribute('x', f2(x0)); el.setAttribute('width', f2(Math.max(0, x1 - x0))); };
  const hide = el => { el.style.display = 'none'; };

  function drawHero(x, y, { sy = 1, r = 0, dead = false, o = 1 } = {}) {
    heroG.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(r)} 0 ${f2(-6 * u)})`);
    hero.body.setAttribute('transform', `scale(${f2(1 / Math.sqrt(sy))} ${f2(sy)})`);
    hero.eyes.style.display = dead ? 'none' : '';
    hero.xs.style.display = dead ? '' : 'none';
    heroG.setAttribute('opacity', f2(o));
  }
  function scenery(X) {
    clouds.setAttribute('transform', `translate(${f2(-((X * 0.15) % (w * 1.0)))} 0)`);
    const off = -((X * 0.45) % (w * 0.72));
    let d = `M${f2(off - w * 0.72)} ${f2(hh * 0.72)}`;
    for (let k = -1; k < 3; k++) { const x0 = off + k * w * 0.72; d += `Q${f2(x0 + w * 0.18)} ${f2(hh * 0.52)} ${f2(x0 + w * 0.36)} ${f2(hh * 0.72)}T${f2(x0 + w * 0.72)} ${f2(hh * 0.72)}`; }
    hills.setAttribute('d', d + `V${hh}H${f2(off - w * 0.72)}Z`);
  }
  function leapMode(t, L) {
    scenery(0);
    const x0 = 0.2 * w, x1 = 0.8 * w, peak = 46 * u;
    pitRect(pitEls[0], 0.24 * w, 0.7 * w); hide(pitEls[1]); hide(pitEls[2]);
    spikeEl.setAttribute('d', '');
    flagG.style.display = '';
    const fq = E.out3(clamp((t - L.flag) / 0.3));
    flagG.setAttribute('transform', `translate(${f2(0.88 * w)} ${f2(gy)})`);
    flag.setAttribute('transform', `translate(0 ${f2(lerp(19 * u, 0, fq))})`);
    const q = clamp((t - L.from) / (L.to - L.from));
    const pos = qq => [lerp(x0, x1, qq), gy - arc4(qq * 0.92 + 0.04) * peak - (qq > 0.96 ? 0 : 0)];
    L.coins.forEach((tc, i) => {
      const qc = clamp((tc - L.from) / (L.to - L.from)), [cx, cy] = pos(qc);
      const c = coinEls[i], taken = t >= tc;
      c.style.display = taken ? 'none' : '';
      c.setAttribute('transform', `translate(${f2(cx + 3 * u)} ${f2(cy - 10 * u)}) scale(${f2(Math.max(0.3, Math.abs(Math.cos(t * 5 + i))))} 1)`);
      const pk = (t - tc) / 0.4;
      popEls[i].style.display = pk >= 0 && pk < 1 ? '' : 'none';
      if (pk >= 0 && pk < 1) { popEls[i].setAttribute('transform', `translate(${f2(cx + 3 * u)} ${f2(cy - 10 * u)}) scale(${f2(0.6 + 1.2 * E.out3(pk))})`); popEls[i].setAttribute('opacity', f2(1 - pk)); }
    });
    for (let i = L.coins.length; i < coinEls.length; i++) hide(coinEls[i]);
    if (t < L.to) {
      const [x, y] = pos(q);
      drawHero(x, y, { sy: 1.1, r: 18 * Math.sin(Math.PI * q) });
    } else {
      // landed on the goal: squash, then a happy bounce on each beat
      const after = t - L.to, b = (after % 0.5) / 0.5;
      const yb = after < 0.3 ? 0 : arc4(b) * 5 * u;
      drawHero(x1, gy - yb, { sy: (1 - ring(t, L.to, 0.3, 0.3, 3.4)) * (1 + 0.06 * arc4(b)) });
    }
    burst(t, L.flag, x1, gy - 10 * u);
  }
  function runMode(t) {
    const X = V * w * (t - stopped(t));
    scenery(X);
    flagG.style.display = 'none';
    const sx = te => HX + V * w * ((te - stopped(te)) - (t - stopped(t)));
    // pits under the jumps over gaps
    GAPS.forEach((te, i) => { const c = sx(te); if (c > -0.2 * w && c < 1.2 * w) pitRect(pitEls[i], c - 0.09 * w, c + 0.09 * w); else hide(pitEls[i]); });
    for (let i = GAPS.length; i < pitEls.length; i++) hide(pitEls[i]);
    let sd = '';
    for (const te of SPIKES) {
      const c = sx(te);
      if (c < -0.2 * w || c > 1.2 * w) continue;
      for (let k = -2; k < 2; k++) { const x = c + k * 3.2 * u; sd += `M${f2(x)} ${f2(gy)}l${f2(1.6 * u)} ${f2(-5 * u)}l${f2(1.6 * u)} ${f2(5 * u)}Z`; }
    }
    spikeEl.setAttribute('d', sd);
    // coins (the next few on screen)
    let n = 0;
    for (const tc of COINS) {
      const c = sx(tc);
      if (c < -0.1 * w || c > 1.15 * w || t >= tc) continue;
      if (n >= coinEls.length) break;
      const el = coinEls[n++];
      el.style.display = '';
      el.setAttribute('transform', `translate(${f2(c)} ${f2(gy - 19 * u)}) scale(${f2(Math.max(0.3, Math.abs(Math.cos(t * 5 + tc))))} 1)`);
    }
    for (let i = n; i < coinEls.length; i++) hide(coinEls[i]);
    const lastCoin = COINS.filter(c => c <= t).pop();
    popEls.forEach((p, i) => {
      const pk = i === 0 && lastCoin != null ? (t - lastCoin) / 0.35 : 2;
      p.style.display = pk >= 0 && pk < 1 ? '' : 'none';
      if (pk >= 0 && pk < 1) { p.setAttribute('transform', `translate(${f2(HX)} ${f2(gy - 19 * u)}) scale(${f2(0.6 + 1.1 * E.out3(pk))})`); p.setAttribute('opacity', f2(1 - pk)); }
    });
    // the hero's height: the sum of its jumps
    let yj = 0;
    for (const [t0, d, hgt] of JUMPS) yj = Math.max(yj, arc4((t - t0) / d) * hgt * u);
    // duck under the ball
    const duck = Math.max(0, 1 - Math.abs(t - T.duck) / 0.22);
    // the delay beat's big cannon: in from the right, charges, stands, fires over the hero's head
    const cx = sx(T.charge) + (0.82 - 0.3) * w;
    const onC = cx > -0.3 * w && cx < 1.3 * w;
    cannon.style.display = onC ? '' : 'none';
    if (onC) {
      const ch = clamp((t - T.charge) / 0.5), held = t >= T.still && t < T.shot;
      const swell = t < T.shot ? 1 + 0.35 * E.out3(ch) + (held ? 0 : 0.04 * Math.sin(t * 60) * ch) : 1 + 0.35 * (1 - E.out3(clamp((t - T.shot) / 0.15)));
      const kick = t >= T.shot ? ring(t, T.shot, 1, 0.3, 4) : 0;
      cannon.setAttribute('transform', `translate(${f2(cx + kick * 4 * u)} ${f2(gy - 10 * u)})`);
      barrel.setAttribute('transform', `scale(${f2(swell)})`);
      fuse.style.display = t >= T.charge && t < T.shot ? '' : 'none';
      fuse.setAttribute('transform', `translate(${f2(4 * u)} ${f2(-8 * u)}) scale(${f2(0.8 + 0.4 * Math.abs(Math.sin(t * 40)))})`);
    }
    // the ball to duck under
    const bq = (t - (T.duck - 0.6)) / 0.9;
    ball.style.display = bq >= 0 && bq < 1 ? '' : 'none';
    if (bq >= 0 && bq < 1) { ball.setAttribute('cx', f2(lerp(1.1 * w, -0.1 * w, bq))); ball.setAttribute('cy', f2(gy - 9 * u)); }
    // the big ball: over the hero's head on the shot
    const fb = t - T.shot;
    bigBall.style.display = fb >= -0.03 && fb < 0.2 ? '' : 'none';
    if (fb >= -0.03 && fb < 0.2) bigBall.setAttribute('transform', `translate(${f2(HX + 2 * u - fb * 3.2 * w)} ${f2(gy - 23 * u)})`);
    const fl = t - T.shot;
    flash.style.display = fl >= 0 && fl < 0.25 ? '' : 'none';
    if (fl >= 0 && fl < 0.25) { flash.setAttribute('cx', f2(HX)); flash.setAttribute('cy', f2(gy - 18 * u)); flash.setAttribute('r', f2(6 * u + 60 * u * E.out3(fl / 0.25))); flash.setAttribute('opacity', f2(1 - fl / 0.25)); }
    const flinch = t >= T.shot ? Math.max(0, ring(t, T.shot, 0.45, 0.35, 3)) : 0;
    const brace = t >= T.charge && t < T.shot ? 0.12 * E.out3(clamp((t - T.charge) / 0.3)) : 0;
    drawHero(HX, gy - yj, { sy: 1 - 0.45 * duck - brace - flinch + (yj > 0.5 * u ? 0.1 : 0) });
    burst(t, T.cheer, HX, gy - 14 * u);
    burst2(t, T.wow, HX, gy - 14 * u);
  }
  function hardMode(t) {
    scenery(0);
    flagG.style.display = '';
    flagG.setAttribute('transform', `translate(${f2(0.88 * w)} ${f2(gy)})`);
    flag.setAttribute('transform', `translate(0 ${f2(lerp(19 * u, 0, E.out3(clamp((t - T.cleared) / 0.3))))})`);
    pitRect(pitEls[0], 0.4 * w, 0.62 * w); hide(pitEls[1]); hide(pitEls[2]);
    spikeEl.setAttribute('d', '');
    coinEls.forEach(hide); popEls.forEach(hide);
    const [f1, f2t] = T.fall;
    const xEdge = 0.36 * w;
    // two tries that fall short, then the friend's clean jump
    const tryAt = (t0, tF) => {
      // run in from the left (t0 - 0.3), take off at t0 - 0.12, drop into the pit at tF
      const q = clamp((t - (t0 - 0.42)) / 0.3);
      if (t < t0 - 0.12) return { x: lerp(0.12 * w, xEdge, q), y: gy, dead: false };
      const fq = clamp((t - (t0 - 0.12)) / 0.12);
      if (t < tF) return { x: lerp(xEdge, 0.46 * w, fq), y: gy - arc4(fq * 0.5) * 8 * u, dead: false };
      return { x: 0.5 * w, y: gy + Math.min(40 * u, (t - tF) * 120 * u), dead: true };
    };
    let p;
    if (t < f1 + 0.15) p = tryAt(f1, f1);
    else if (t < f2t + 0.15) p = tryAt(f2t, f2t);
    else if (t < T.helpHops[0]) {
      p = { x: 0.2 * w, y: gy - Math.abs(Math.sin((t - f2t) * TAU * 1.5)) * 1.5 * u, dead: false };
    } else {
      const run = clamp((t - T.helpHops[0]) / (T.cleared - 0.25 - T.helpHops[0]));
      if (t < T.cleared - 0.25) p = { x: lerp(0.2 * w, xEdge, run), y: gy };
      else if (t < T.cleared) { const q = (t - (T.cleared - 0.25)) / 0.25; p = { x: lerp(xEdge, 0.72 * w, q), y: gy - arc4(q) * 26 * u }; }
      else p = { x: 0.72 * w, y: gy - (t - T.cleared > 0.3 ? arc4(((t - T.cleared) % 0.5) / 0.5) * 4 * u : 0) };
    }
    drawHero(p.x, p.y, { dead: p.dead, sy: p.dead ? 0.9 : 1 });
    xEls.forEach((el, i) => {
      const tf = T.fall[i], k = t >= tf ? spring(t - tf, 0.4, 4) : 0;
      el.style.display = t >= tf && t < T.helpHops[0] ? '' : 'none';
      el.setAttribute('transform', `translate(${f2(0.51 * w + i * 9 * u)} ${f2(gy - 14 * u - i * 4 * u)}) scale(${f2(k)})`);
    });
    sweat.style.display = t >= f2t + 0.3 && t < T.helpHops[0] ? '' : 'none';
    sweat.setAttribute('transform', `translate(${f2(0.2 * w + 7 * u)} ${f2(gy - 15 * u + ((t * 2) % 1) * 3 * u)})`);
    burst(t, T.cleared, 0.72 * w, gy - 10 * u);
  }

  return {
    set(t) {
      ball.style.display = 'none';
      bigBall.style.display = 'none';
      cannon.style.display = 'none';
      flash.style.display = 'none';
      crosses.style.display = 'none';
      sweat.style.display = 'none';
      burst2(-9, 0, 0, 0);
      const L = t >= B.stop && t < B.poster ? leaps[1] : t < T.shareClick ? leaps[0] : null;
      if (L) { leapMode(t, L); return; }
      if (t >= T.fall[0] - 0.6 && t < B.party) { crosses.style.display = ''; hardMode(t); return; }
      burst(-9, 0, 0, 0);
      runMode(t);
    },
  };
}

/** Each player's presses in the party (film seconds), from game.js; kept under this name for the style films. */
export const RACE = Object.fromEntries(Object.entries(HOPS).map(([who, list]) => [who, list.map(([t]) => t)]));

// ================================================================ the shared pictures, printed as the game is
let UID = 0;
const show = (el, on) => { el.style.display = on ? '' : 'none'; };
const rad = d => (d * Math.PI) / 180;
const mod = (a, m) => ((a % m) + m) % m;

/**
 * A picture's print in its own units (game.js prints the game the same way): a layer's fills lie under its line; a
 * shape is a paper knockout, its colour a little off register (multiply) and its blue line, which boils eight times
 * a second. layer(parent, true) gives the boil a wide margin, for small parts whose line a tight one would cut.
 */
function printer(svg, lw) {
  const id = `fmPic${++UID}`;
  const defs = svg.querySelector(':scope > defs') || s('defs', {}, svg);
  const turbs = [];
  const boil = (fid, m) => {
    const f = s('filter', { id: fid, x: `-${m}%`, y: `-${m}%`, width: `${100 + 2 * m}%`, height: `${100 + 2 * m}%` }, defs);
    turbs.push(s('feTurbulence', { type: 'fractalNoise', baseFrequency: 0.18, numOctaves: 2, seed: 1, result: 'n' }, f));
    s('feDisplacementMap', { in: 'SourceGraphic', in2: 'n', scale: 0.6, xChannelSelector: 'R', yChannelSelector: 'G' }, f);
    return `url(#${fid})`;
  };
  const tight = boil(id, 4), wide = boil(`${id}w`, 30);
  let n0 = 0, nId = 0;
  const P = {
    defs, lw,
    uid: () => `${id}x${++nId}`,
    step(t) { const n = 1 + (Math.floor(t * 8) % 3); if (n !== n0) { for (const tb of turbs) tb.setAttribute('seed', n); n0 = n; } },
    layer(parent, small = false) { const g = s('g', {}, parent); return { g, f: s('g', {}, g), l: s('g', { filter: small ? wide : tight }, g) }; },
    shape(L, tag, attrs, colour, w = lw) {
      s(tag, { ...attrs, fill: PAPER }, L.f);
      const c = s(tag, { ...attrs, fill: colour, transform: `translate(0.42 0.3)${attrs.transform ? ` ${attrs.transform}` : ''}` }, L.f);
      c.style.mixBlendMode = 'multiply';
      if (w) s(tag, { ...attrs, fill: 'none', stroke: BLUE, 'stroke-width': f2(w), 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, L.l);
      return c;
    },
    line(L, d, w = lw, colour = BLUE) { return s('path', { d, fill: 'none', stroke: colour, 'stroke-width': f2(w), 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, L.l); },
    clip(build) { const cid = P.uid(); build(s('clipPath', { id: cid }, defs)); return `url(#${cid})`; },
    /** A fill of small dots in staggered rows (wallpaper, a canvas grid). */
    dots(colour, gap, r) {
      const pid = P.uid(), pat = s('pattern', { id: pid, width: gap, height: gap, patternUnits: 'userSpaceOnUse' }, defs);
      s('circle', { cx: gap / 4, cy: gap / 4, r, fill: colour }, pat);
      s('circle', { cx: (gap * 3) / 4, cy: (gap * 3) / 4, r, fill: colour }, pat);
      return `url(#${pid})`;
    },
  };
  return P;
}
/** A thing that moves: its fills and its line in a layer under one transform (as game.js). */
function sprite(L) {
  const sf = s('g', {}, L.f), sl = s('g', {}, L.l);
  let shown = null;
  return {
    f: sf, l: sl, L: { f: sf, l: sl },
    set(tr, on = true) {
      if (on !== shown) { const d = on ? '' : 'none'; sf.style.display = d; sl.style.display = d; shown = on; }
      if (on) { sf.setAttribute('transform', tr); sl.setAttribute('transform', tr); }
    },
  };
}
/** The game's cloud (game.js), its flat foot at y + 3k. */
const cloudD = (x, y, k) => `M${f2(x - 5 * k)} ${f2(y + 3 * k)}a${f2(4 * k)} ${f2(4 * k)} 0 0 1 ${f2(3 * k)} ${f2(-6.5 * k)}a${f2(5.5 * k)} ${f2(5.5 * k)} 0 0 1 ${f2(10 * k)} ${f2(-1 * k)}a${f2(4 * k)} ${f2(4 * k)} 0 0 1 ${f2(4.5 * k)} ${f2(7.5 * k)}Z`;
/** A four-point sparkle of radius r. */
const sparkD = r => `M0 ${f2(-r)}Q0 0 ${f2(r)} 0Q0 0 0 ${f2(r)}Q0 0 ${f2(-r)} 0Q0 0 0 ${f2(-r)}Z`;
const heartD = k => `M0 ${f2(2.2 * k)}C${f2(-3.4 * k)} ${f2(-0.4 * k)} ${f2(-3 * k)} ${f2(-4 * k)} 0 ${f2(-2.3 * k)}C${f2(3 * k)} ${f2(-4 * k)} ${f2(3.4 * k)} ${f2(-0.4 * k)} 0 ${f2(2.2 * k)}Z`;
/** Seeded blink times between a and b, two to four seconds apart. */
const blinkTimes = (a, b, seed) => { const R = rng(seed), out = []; for (let t = a + R() * 1.5; t < b; t += 2.1 + R() * 1.7) out.push(+t.toFixed(3)); return out; };

// ---------------------------------------------------------------- 摄像头: 大聪明 on his camera, at home
const CONG = CASTC.riso.cong, BLUSH = '#FF48B0';
const PAWN_BODY = 'M-35-7c0-33 12.5-50 35-50s35 17 35 50q0 7-7.5 7h-55Q-35 0-35-7Z';
const PHY = -86, PHR = 24; // the couch pawn's head centre and radius (cast.js)

/**
 * 大聪明 on his camera: the couch's pawn (cast.js) in his orange with the pink headphones, head and shoulders in his
 * yellow beanbag against his peach wall (homes.js): the floor lamp glowing, a shelf with books and a plant, the
 * window's light across the wall with motes in it. He breathes, blinks and looks about; he waves when the camera comes
 * on (T.camShare), pulls a face for 阿点 at `face`, laughs on his turn in the voice beat, at the cat, the danmaku and
 * the tomato, and bounces on the beat in the poster. Units: 100 to the picture's height.
 */
export function camPic(svg, w, hh, face) {
  const u = hh / 100, W = w / u, cx = W / 2, small = w < 300;
  const P = printer(svg, small ? 0.8 : 0.55);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  // his wall, a halftone on it, the window's light falling across it from the left
  s('rect', { x: -1, y: -1, width: f2(W + 2), height: 102, fill: '#FFE6D2' }, root);
  if (!small) s('rect', { width: f2(W), height: 100, fill: P.dots('#FFD6BE', 7, 0.6) }, root);
  for (const [a, b] of [[0.03, 0.16], [0.19, 0.24]]) s('path', { d: `M${f2(a * W)} -1H${f2(b * W)}L${f2(b * W + 34)} 101H${f2(a * W + 34)}Z`, fill: '#FFF8F0', opacity: 0.72 }, root);
  // the floor lamp beside the beanbag and its glow
  const lx = W - Math.max(11, 0.09 * W);
  const glow = s('g', {}, root);
  s('path', { d: `M${f2(lx - 8)} 21L${f2(lx - 26)} 101H${f2(lx + 26)}L${f2(lx + 8)} 21Z`, fill: '#FFF3C2', opacity: 0.5 }, glow);
  s('circle', { cx: f2(lx), cy: 15, r: 19, fill: '#FFF0B0', opacity: 0.55 }, glow);
  s('circle', { cx: f2(lx), cy: 15, r: 11, fill: '#FFF8D8', opacity: 0.85 }, glow);
  const bg = P.layer(root);
  P.shape(bg, 'rect', { x: f2(lx - 0.9), y: 21, width: 1.8, height: 83, rx: 0.9 }, '#FFFFFF');
  P.shape(bg, 'path', { d: `M${f2(lx - 5)} 8H${f2(lx + 5)}L${f2(lx + 10)} 21H${f2(lx - 10)}Z` }, YEL);
  s('path', { d: `M${f2(lx - 3.4)} 11H${f2(lx + 0.6)}`, stroke: '#FFFFFF', 'stroke-width': 1.3, 'stroke-linecap': 'round', opacity: 0.85 }, bg.f);
  // the shelf: books, one leaning, a little photo, a plant whose vine hangs over the edge
  const sx0 = 3, sx1 = cx - 37, sy = 31;
  if (!small && sx1 - sx0 >= 24) {
    let x = sx0 + 1.6;
    for (const [bw, bh, c] of [[3.4, 11, '#9DB4F5'], [2.8, 9, '#FFA3CF'], [3.8, 12.5, '#FFE27A'], [3, 10, '#A6E6C0'], [3.2, 11.5, '#FFB98A']]) {
      if (x + bw > sx1 - 17) break;
      P.shape(bg, 'rect', { x: f2(x), y: f2(sy - bh), width: bw, height: bh, rx: 0.5 }, c);
      x += bw + 0.2;
    }
    P.shape(bg, 'path', { d: `M${f2(x + 0.4)} ${sy}h3l3.2-9.4h-3Z` }, '#C9B3FF');
    x += 7.6;
    const px = sx1 - 6.5;
    if (px - 4 - x > 8) {
      const fx = (x + px - 4) / 2;
      P.shape(bg, 'rect', { x: f2(fx - 3.2), y: sy - 8.6, width: 6.4, height: 8.6, rx: 0.8 }, '#FFFFFF');
      s('path', { d: heartD(0.75), fill: PINK, transform: `translate(${f2(fx)} ${sy - 4.4})` }, bg.f);
    }
    for (const [dx, dy, r] of [[-3.3, -9.6, -38], [0, -12.2, 0], [3.3, -9.6, 38]]) P.shape(bg, 'ellipse', { cx: f2(px + dx), cy: f2(sy + dy), rx: 2.1, ry: 3.8, transform: `rotate(${r} ${f2(px + dx)} ${f2(sy + dy)})` }, '#7AD49A');
    P.shape(bg, 'path', { d: `M${f2(px - 3.6)} ${sy - 6.2}h7.2l-1 6.2h-5.2Z` }, '#FF9CC8');
    P.line(bg, `M${f2(px + 2.2)} ${sy - 1.5}c2.6 3-0.6 6 1 9.6s-0.8 6 0.4 9`, 0.45);
    for (const [dx, dy, r] of [[4, 4.6, 30], [2.6, 9.6, -30], [4.4, 14.2, 30]]) P.shape(bg, 'ellipse', { cx: f2(px + dx), cy: f2(sy + dy), rx: 1.7, ry: 1.1, transform: `rotate(${r} ${f2(px + dx)} ${f2(sy + dy)})` }, '#7AD49A', 0.4);
    P.shape(bg, 'rect', { x: sx0, y: sy, width: f2(sx1 - sx0), height: 2.4, rx: 1 }, '#F5B47E');
  }
  // the beanbag he sinks into (homes.js): its shadow side away from the window, a highlight, a seam, a crease
  const bean = P.layer(root);
  const bw = clamp(0.34 * W, 46, 62), bt = 30;
  const beanD = `M${f2(cx - bw)} 104C${f2(cx - bw - 4)} 60 ${f2(cx - 0.6 * bw)} ${bt} ${f2(cx)} ${bt}S${f2(cx + bw + 4)} 60 ${f2(cx + bw)} 104Z`;
  P.shape(bean, 'path', { d: beanD }, '#FFD23F');
  const beanShade = s('g', { 'clip-path': P.clip(cp => s('path', { d: beanD }, cp)) }, bean.f);
  s('ellipse', { cx: f2(cx + 1.05 * bw), cy: 70, rx: f2(0.5 * bw), ry: 46, fill: '#F2A81C', opacity: 0.38 }, beanShade);
  s('path', { d: `M${f2(cx - 0.8 * bw)} 78Q${f2(cx - 0.74 * bw)} ${bt + 10} ${f2(cx - 0.3 * bw)} ${bt + 3.5}`, fill: 'none', stroke: '#FFF0A6', 'stroke-width': 3.2, 'stroke-linecap': 'round', opacity: 0.9 }, beanShade);
  s('circle', { cx: f2(cx - 0.84 * bw), cy: 86, r: 1.3, fill: '#FFF0A6', opacity: 0.9 }, beanShade);
  P.line(bean, `M${f2(cx + 0.18 * bw)} ${bt + 0.8}Q${f2(cx + 0.55 * bw)} ${bt + 14} ${f2(cx + 0.64 * bw)} 72`, P.lw * 0.8);
  P.line(bean, `M${f2(cx - 0.62 * bw)} 58q3 2.4 2 6.4`, P.lw * 0.8);
  const motes = small ? [] : Array.from({ length: 7 }, (_, i) => s('circle', { r: f2(0.45 + (i % 3) * 0.22), fill: '#FFFFFF' }, root));
  // him: the pawn's own units, scaled; the head 46 down the picture
  const K = 1.02, OY = 46 - PHY * K, LW = 1.9;
  const him = s('g', {}, root);
  const bodyL = P.layer(him);
  P.shape(bodyL, 'path', { d: PAWN_BODY }, CONG, LW);
  const bodyShade = s('g', { 'clip-path': P.clip(cp => s('path', { d: PAWN_BODY }, cp)) }, bodyL.f);
  s('ellipse', { cx: 2, cy: -56, rx: 21, ry: 8, fill: '#D9541E', opacity: 0.26 }, bodyShade);
  s('path', { d: 'M-27-18Q-24-42-8-50', fill: 'none', stroke: '#FFFFFF', 'stroke-width': 4.5, 'stroke-linecap': 'round', opacity: 0.3 }, bodyShade);
  const headG = s('g', {}, him);
  const headL = P.layer(headG);
  P.shape(headL, 'circle', { cx: 0, cy: PHY, r: PHR }, CONG, LW);
  const headShade = s('g', { 'clip-path': P.clip(cp => s('circle', { cx: 0, cy: PHY, r: PHR }, cp)) }, headL.f);
  s('path', { d: `M-40 ${PHY - 40}h80v80h-80ZM${-4 - PHR} ${PHY - 5}a${PHR} ${PHR} 0 1 0 ${2 * PHR} 0a${PHR} ${PHR} 0 1 0 ${-2 * PHR} 0Z`, fill: '#D9541E', 'fill-rule': 'evenodd', opacity: 0.22 }, headShade);
  s('ellipse', { cx: -9.5, cy: PHY - 12, rx: 6.8, ry: 3.7, fill: '#FFFFFF', opacity: 0.5, transform: `rotate(-32 -9.5 ${PHY - 12})` }, headShade);
  s('circle', { cx: -16.5, cy: PHY - 3.5, r: 1.5, fill: '#FFFFFF', opacity: 0.45 }, headShade);
  const blush = s('g', {}, headL.f);
  for (const sd of [-1, 1]) s('ellipse', { cx: sd * 14, cy: PHY + 9, rx: 4.8, ry: 2.7, fill: BLUSH, opacity: 0.72 }, blush);
  const EYES = ['dot', 'wide', 'happy', 'squeeze'];
  const eyes = [-1, 1].map(sd => {
    const f = s('g', {}, headL.f), l = s('g', {}, headL.l), k = {};
    k.dot = s('g', {}, f);
    s('ellipse', { rx: 3.3, ry: 4.1, fill: BLUE }, k.dot);
    s('circle', { cx: -1.2, cy: -1.6, r: 1.3, fill: '#FFFFFF' }, k.dot);
    s('circle', { cx: 1.1, cy: 1.6, r: 0.6, fill: '#FFFFFF' }, k.dot);
    k.wide = s('g', {}, f);
    s('ellipse', { rx: 4.4, ry: 5.3, fill: BLUE }, k.wide);
    s('circle', { cx: -1.5, cy: -2.1, r: 1.8, fill: '#FFFFFF' }, k.wide);
    s('circle', { cx: 1.5, cy: 2, r: 0.8, fill: '#FFFFFF' }, k.wide);
    k.happy = P.line({ l }, 'M-3.8 1.5Q0-3.8 3.8 1.5', 2.3);
    k.squeeze = P.line({ l }, sd < 0 ? 'M-3.2-3.6 2.9 0-3.2 3.6' : 'M3.2-3.6-2.9 0 3.2 3.6', 2.3);
    return { f, l, k };
  });
  const mf = s('g', {}, headL.f), ml = s('g', {}, headL.l);
  const M = {
    smile: P.line({ l: ml }, 'M-4.2-0.8Q0 3 4.2-0.8', 2.1),
    open: s('path', { d: '', fill: BLUE }, mf),
    tongue: s('ellipse', { cx: 0, cy: 2.6, rx: 2.5, ry: 1.4, fill: '#FF7A8C' }, mf),
    out: s('path', { d: 'M0.2 0.4h4.4v2.9a2.2 2.2 0 0 1-4.4 0Z', fill: '#FF7A8C', stroke: BLUE, 'stroke-width': 1.1, 'stroke-linejoin': 'round' }, mf),
  };
  // the headphones: the band over the head, the pink cups
  const phL = P.layer(headG, true);
  P.line(phL, `M-25 ${PHY - 7}C-25 ${PHY - 35} 25 ${PHY - 35} 25 ${PHY - 7}`, 3.4);
  for (const sd of [-1, 1]) {
    P.shape(phL, 'rect', { x: sd * 25 - 5, y: PHY - 6, width: 10, height: 16, rx: 5 }, BLUSH, LW);
    s('path', { d: `M${sd * 25 - 2} ${PHY - 2}v6`, stroke: '#FFFFFF', 'stroke-width': 1.6, 'stroke-linecap': 'round', opacity: 0.6 }, phL.f);
  }
  const handL = P.layer(him, true);
  const hands = {};
  for (const k of ['L', 'R']) {
    hands[k] = sprite(handL);
    P.shape(hands[k].L, 'circle', { r: 8 }, CONG, LW);
    s('circle', { cx: -2.6, cy: -3, r: 2.3, fill: '#FFFFFF', opacity: 0.45 }, hands[k].f);
  }
  const fxL = P.layer(him, true);
  const marks = [-1, 1].map(sd => P.line(fxL, `M${sd * 32} ${PHY - 17}l${sd * 5}-4.5M${sd * 34} ${PHY - 7}h${sd * 6.5}M${sd * 32} ${PHY + 3}l${sd * 5} 4.5`, 2));
  const waveArcs = P.line(fxL, 'M3-11a12 12 0 0 1 8 7M6-16a17 17 0 0 1 11 9', 1.8);

  const BL = blinkTimes(B.anyone, B.done, 11);
  const laugh = (o, q, k) => {
    o.eyes = q < 0.55 && k > 0.6 ? 'squeeze' : 'happy'; o.mouth = 'open'; o.mo = 0.8 + 0.2 * Math.sin(q * 30);
    o.tilt = -7 * k + 2.5 * Math.sin(q * 17); o.hy = -1.8 * Math.abs(Math.sin(q * 8.5)) * k; o.laugh = k; o.look = [0, -0.4];
  };
  const fade = (q, d, end) => Math.min(clamp(q / 0.12), 1 - clamp((q - end) / d));
  const poster = (t, o) => {
    o.dy = -2.4 * arc4(mod(t, 0.5) / 0.5); o.eyes = 'happy'; o.mouth = 'open'; o.mo = 0.5;
    if (t >= T.labels[1] && t < T.labels[1] + 0.9) { o.eyes = 'dot'; o.mo = 0.3 + 0.6 * Math.abs(Math.sin((t - T.labels[1]) * 14)); }
    if (t >= T.throw2 && t < T.throw2 + 0.6) { o.eyes = 'squeeze'; o.mo = 0.9; }
    if (t >= T.wow && t < T.hop) laugh(o, t - T.wow, 1);
    if (t >= T.hop && t < T.flop) { o.dy = -9 * arc4((t - T.hop) / (T.flop - T.hop)); o.mo = 0.9; }
    if (t >= T.flop) { o.tilt = 12 * E.out3(clamp((t - T.flop) / 0.3)); o.mouth = 'smile'; o.dy = 3 * ring(t, T.flop, 1, 0.3, 3.4); }
  };
  // what he does when, [from, to, (seconds in, the pose, film time)]; the first that holds wins, else he idles
  const SEGS = [
    [T.camShare, T.camShare + 1.5, (q, o) => {
      o.z = 1 + 0.1 * (1 - E.out3(clamp(q / 0.45)));
      o.eyes = 'happy'; o.mouth = 'open'; o.mo = 0.65;
      const up = E.out3(clamp(q / 0.22)) * (1 - E.in2(clamp((q - 1.2) / 0.3))), sw = Math.sin(q * 15);
      o.hands = { R: [44 + 4 * sw, PHY + 14 - 28 * up, up] }; o.tilt = 6 * up; o.wave = up; o.sw = sw;
    }],
    [face, face + 1.2, (q, o) => { const k = 1 - E.in2(clamp((q - 0.9) / 0.3)); o.eyes = 'squeeze'; o.mouth = 'out'; o.tilt = 10 * Math.sin(q * 9) * k; o.hx = 2.4 * Math.sin(q * 9) * k; }],
    [T.phoneWow, T.phoneWow + 1, (q, o) => { o.eyes = 'wide'; o.mouth = 'o'; o.mo = 0.8; o.dy = -2.5 * E.out3(clamp(q / 0.2)) * (1 - clamp((q - 0.7) / 0.3)); o.look = [0, -0.6]; }],
    [T.voiceJoin[2], T.voiceJoin[2] + 0.9, (q, o) => { const k = Math.sin(Math.PI * clamp(q / 0.9)); o.hands = { R: [24, PHY + 4, k] }; o.eyes = 'happy'; o.tilt = 5 * k; }],
    [T.voiceTurns[0], T.voiceTurns[2], (q, o) => { o.look = [-1.6, 0]; o.tilt = -3; }],
    [T.voiceTurns[2], B.chat + 0.4, (q, o) => laugh(o, q, fade(q, 0.35, 1.05))],
    [B.chat + 0.4, T.fileDrop, (q, o) => { o.look = [0.6, 1.8]; o.tilt = 2; }],
    [T.fileDrop, T.fileDrop + 1.1, (q, o) => { o.eyes = 'happy'; o.mouth = 'open'; o.mo = 0.5; o.tilt = 5; }],
    [T.video, T.pause, (q, o) => { o.look = [0.4, 0.8]; }],
    [T.pause, T.play, (q, o) => { o.eyes = 'wide'; o.mouth = 'o'; o.mo = 0.6; }],
    [T.play, B.help + 0.5, (q, o) => laugh(o, q, fade(q, 0.4, 1.1))],
    [T.fall[1], T.fall[1] + 0.45, (q, o) => { o.eyes = 'wide'; o.mouth = 'o'; o.mo = 0.5; }],
    [T.cleared, T.cleared + 1.1, (q, o) => {
      const k = Math.sin(Math.PI * clamp(q / 1.1));
      o.eyes = 'happy'; o.mouth = 'open'; o.mo = 0.8; o.dy = -2 * k;
      o.hands = { L: [-43, PHY + 12 - 20 * k, k], R: [43, PHY + 12 - 20 * k, k] };
    }],
    [B.party, T.summit, (q, o) => { o.look = [0.4, 1.6]; o.mouth = 'out'; o.tilt = 3 * Math.sin(q * 3); }],
    [T.summit, T.summit + 1.2, (q, o) => laugh(o, q, fade(q, 0.3, 0.9))],
    [T.tomatoPick, T.splat, (q, o) => { o.eyes = 'happy'; o.tilt = -5; }],
    [T.splat, T.splat + 1.5, (q, o) => laugh(o, q, fade(q, 0.4, 1.1))],
    [B.poster, B.last, (q, o, t) => poster(t, o)],
  ];
  let curE = '', curM = '';
  return {
    set(t) {
      P.step(t);
      const o = { eyes: 'dot', mouth: 'smile', mo: 0.5, look: [1.3 * Math.sin(t * 0.7), 0.5 * Math.sin(t * 0.43 + 1)], tilt: 3 * Math.sin(t * 0.9 + 1), hx: 0.9 * Math.sin(t * 1.3), hy: 0.7 * Math.sin(t * 2.1), dy: 0, z: 1, hands: null, laugh: 0, wave: 0, sw: 0 };
      for (const [a, b, fn] of SEGS) if (t >= a && t < b) { fn(t - a, o, t); break; }
      const br = 0.014 * Math.sin(t * 2.4);
      him.setAttribute('transform', `translate(${f2(cx + o.hx * 0.25)} ${f2(OY + o.dy)}) scale(${(K * o.z).toFixed(4)})`);
      bodyL.g.setAttribute('transform', `scale(${(1 - br * 0.5).toFixed(4)} ${(1 + br).toFixed(4)})`);
      headG.setAttribute('transform', `translate(${f2(o.hx)} ${f2(o.hy - 57 * br)}) rotate(${f2(o.tilt)} 0 ${PHY})`);
      const bl = o.eyes === 'dot' || o.eyes === 'wide' ? blinkAt(t, BL) : 0;
      eyes.forEach((e, i) => {
        const tr = `translate(${f2((i ? 8.5 : -8.5) + o.look[0])} ${f2(PHY + 2 + o.look[1])}) scale(1 ${(1 - 0.9 * bl).toFixed(3)})`;
        e.f.setAttribute('transform', tr); e.l.setAttribute('transform', tr);
      });
      if (o.eyes !== curE) { for (const e of eyes) for (const k of EYES) show(e.k[k], k === o.eyes); curE = o.eyes; }
      const mt = `translate(${f2(o.look[0] * 0.5)} ${f2(PHY + 12 + o.look[1] * 0.3)})`;
      mf.setAttribute('transform', mt); ml.setAttribute('transform', mt);
      const mk = o.mouth + (o.mouth === 'open' || o.mouth === 'o' ? o.mo.toFixed(2) : '');
      if (mk !== curM) {
        show(M.smile, o.mouth === 'smile' || o.mouth === 'out');
        show(M.open, o.mouth === 'open' || o.mouth === 'o');
        show(M.tongue, o.mouth === 'open' && o.mo > 0.4);
        show(M.out, o.mouth === 'out');
        if (o.mouth === 'o') { const ry = 1.8 + 3 * o.mo, rx = 1.8 + 1.6 * o.mo; M.open.setAttribute('d', `M${f2(-rx)} 1a${f2(rx)} ${f2(ry)} 0 1 0 ${f2(2 * rx)} 0a${f2(rx)} ${f2(ry)} 0 1 0 ${f2(-2 * rx)} 0Z`); }
        if (o.mouth === 'open') { const mw = 5 + 1.4 * o.mo, d = 2 + 5.4 * o.mo; M.open.setAttribute('d', `M${f2(-mw)}-1.2H${f2(mw)}Q${f2(mw)} ${f2(d - 1.2)} 0 ${f2(d - 1.2)}Q${f2(-mw)} ${f2(d - 1.2)} ${f2(-mw)}-1.2Z`); M.tongue.setAttribute('cy', f2(0.6 + 3.6 * o.mo)); }
        curM = mk;
      }
      for (const k of ['L', 'R']) {
        const hp = o.hands && o.hands[k];
        hands[k].set(hp ? `translate(${f2(hp[0])} ${f2(hp[1])}) scale(${f2(Math.max(0.01, hp[2]))})` : '', !!hp && hp[2] > 0.02);
      }
      marks.forEach(el => { show(el, o.laugh > 0.05); if (o.laugh > 0.05) el.setAttribute('opacity', f2(clamp(o.laugh))); });
      show(waveArcs, o.wave > 0.3);
      if (o.wave > 0.3) waveArcs.setAttribute('transform', `translate(${f2(o.hands.R[0])} ${f2(o.hands.R[1])}) rotate(${f2(o.sw * 14)})`);
      glow.setAttribute('opacity', f2(0.94 + 0.06 * Math.sin(t * 1.1)));
      motes.forEach((m, i) => {
        const y = 10 + mod(i * 13 + t * 2.6, 64), x = (0.06 + 0.012 * i) * W + 0.34 * y + 3 * Math.sin(t * 0.6 + i * 2);
        m.setAttribute('cx', f2(x)); m.setAttribute('cy', f2(y)); m.setAttribute('opacity', f2(0.4 + 0.35 * Math.sin(t * 1.7 + i)));
      });
    },
  };
}

// ---------------------------------------------------------------- 画板: 阿点 draws Piika, live
/**
 * Points along pieces from (x, y), about `step` apart: ['L', x, y] a line, ['A', cx, cy, r, deg0, deg1] an arc,
 * ['C', x1, y1, x2, y2, x, y] a cubic, ['F', q => [x, y]] any curve from the current point (q 0..1).
 */
function trace(x, y, pieces, step) {
  const pts = [[x, y]];
  for (const p of pieces) {
    const [x0, y0] = pts[pts.length - 1];
    const f = p[0] === 'L' ? q => [lerp(x0, p[1], q), lerp(y0, p[2], q)]
      : p[0] === 'A' ? q => { const a = rad(lerp(p[4], p[5], q)); return [p[1] + p[3] * Math.cos(a), p[2] + p[3] * Math.sin(a)]; }
        : p[0] === 'C' ? q => { const m = 1 - q; return [m * m * m * x0 + 3 * m * m * q * p[1] + 3 * m * q * q * p[3] + q * q * q * p[5], m * m * m * y0 + 3 * m * m * q * p[2] + 3 * m * q * q * p[4] + q * q * q * p[6]]; }
          : p[1];
    let len = 0, prev = f(0);
    for (let i = 1; i <= 12; i++) { const c = f(i / 12); len += Math.hypot(c[0] - prev[0], c[1] - prev[1]); prev = c; }
    const n = Math.max(1, Math.ceil(len / step));
    for (let i = 1; i <= n; i++) pts.push(f(i / n));
  }
  return pts;
}
/** A hand's line along traced points: a small smooth wobble (seeded), its path and its running lengths. */
function handLine(pts, amp, seed) {
  const R = rng(seed), ph = [R(), R(), R(), R()].map(v => v * TAU);
  let run = 0;
  const out = pts.map(([x, y], i) => {
    if (i) run += Math.hypot(x - pts[i - 1][0], y - pts[i - 1][1]);
    return [x + amp * (Math.sin(run * 0.55 + ph[0]) + 0.45 * Math.sin(run * 1.7 + ph[1])), y + amp * (Math.sin(run * 0.6 + ph[2]) + 0.45 * Math.sin(run * 1.5 + ph[3]))];
  });
  const cum = [0];
  for (let i = 1; i < out.length; i++) cum.push(cum[i - 1] + Math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1]));
  return { pts: out, cum, len: cum[cum.length - 1], d: 'M' + out.map(([x, y]) => `${f2(x)} ${f2(y)}`).join('L') };
}
/** The point at length fraction q along a hand's line. */
function along(st, q) {
  const L = clamp(q) * st.len, c = st.cum;
  let i = 1;
  while (i < c.length - 1 && c[i] < L) i++;
  const k = c[i] > c[i - 1] ? clamp((L - c[i - 1]) / (c[i] - c[i - 1])) : 0;
  return [lerp(st.pts[i - 1][0], st.pts[i][0], k), lerp(st.pts[i - 1][1], st.pts[i][1], k)];
}
/** Piika, the K1 mark (the product's BrandMark, a 32-unit box), as her hand draws it: body, antenna, feet, wink. */
const K1 = [
  handLine(trace(9, 7.8, [['L', 23, 7.8], ['A', 23, 13.2, 5.4, -90, 0], ['L', 28.4, 20.6], ['A', 23, 20.6, 5.4, 0, 90], ['L', 9, 26], ['A', 9, 20.6, 5.4, 90, 180], ['L', 3.6, 13.2], ['A', 9, 13.2, 5.4, 180, 270], ['L', 11.4, 7.7]], 0.45), 0.1, 3),
  handLine(trace(10.4, 3.6, [['L', 16, 7.8], ['L', 21.6, 3.6]], 0.45), 0.07, 5),
  handLine(trace(12, 26, [['L', 9.8, 29.2]], 0.4), 0.04, 7),
  handLine(trace(20, 26, [['L', 22.2, 29.2]], 0.4), 0.04, 9),
  handLine(trace(18.4, 17.9, [['C', 19.7, 16.05, 21.9, 16.05, 23.2, 17.9]], 0.35), 0.04, 11),
];
const K1_EYE = [11.4, 17.5], K1_EYE_R = 1.85;
/** The app's six colours (the film's inks and the cast's). */
const INKS = [BLUE, PINK, '#FFC93C', '#4FCB7E', '#FF8A4C', '#B57CEB'];
/** Her doodles around Piika: [ink, where on the canvas (0..1), strokes in picture units about that point]. */
const DOODLES = [
  [0, [0.14, 0.21], [trace(-6, 3, [['C', -9.5, 3, -9.5, -2.2, -5.2, -2.2], ['C', -5, -7, 2, -7, 2, -3.2], ['C', 4.4, -5.2, 8.4, -3, 6.4, 0.2], ['C', 8.8, 1.2, 7.6, 3, 5.6, 3], ['L', -6, 3]], 0.5)]],
  [0, [0.86, 0.43], [trace(2.2, 3.2, [['L', 2.2, -6]], 0.5), trace(2.2, -6, [['C', 4.6, -5, 5.6, -2.8, 4.2, -0.4]], 0.4), trace(2.2, 3.2, [['A', 0.4, 3.2, 1.8, 0, 360]], 0.4)]],
  [1, [0.13, 0.58], [trace(0, 4.2, [['C', -6.4, -0.8, -4.6, -6.6, 0, -3.2], ['C', 4.6, -6.6, 6.4, -0.8, 0, 4.2]], 0.5)]],
  [1, [0.15, 0.86], [trace(0, 6.5, [['C', 0.8, 3.6, -0.8, 1.2, 0, -0.6]], 0.5), trace(0, -0.2, [['F', q => { const a = Math.PI / 2 + TAU * q, r = 2.4 + 1.4 * Math.cos(5 * TAU * q); return [r * Math.cos(a), -4 + r * Math.sin(a)]; }]], 0.35)]],
  [4, [0.86, 0.17], [trace(3.2, 0, [['A', 0, 0, 3.2, 0, 360]], 0.4), ...Array.from({ length: 8 }, (_, i) => { const a = rad(i * 45 + 22.5); return trace(4.8 * Math.cos(a), 4.8 * Math.sin(a), [['L', 6.8 * Math.cos(a), 6.8 * Math.sin(a)]], 0.4); })]],
  [2, [0.85, 0.84], [trace(0, -5, Array.from({ length: 10 }, (_, i) => { const a = rad(-90 + 36 * (i + 1)), r = i % 2 ? 5 : 2.2; return ['L', r * Math.cos(a), r * Math.sin(a)]; }), 0.4)]],
  [3, [0.5, 0.865], [trace(-18, 0, [['F', q => [-18 + 36 * q, -2.2 * Math.abs(Math.sin(q * 36 * 0.8))]]], 0.3)]],
];

/**
 * 阿点's drawing, live in a drawing app of our own: a top bar (undo, redo, brush sizes, her round avatar), a tool
 * rail (pencil, brush, eraser, bucket, sparkle stamp) and six colour swatches in the film's UI colours, a white
 * canvas on the film's pink plate. From t0 her purple pencil draws Piika stroke by stroke, pours yellow into her,
 * stamps sparkles and doodles around her a colour at a time; each choice is a click on the rail or a swatch. A
 * picture with t0 far back shows the finished drawing (the picker's card). Units: 100 to the picture's height.
 */
export function drawPic(svg, w, hh, t0) {
  const u = hh / 100, W = w / u, small = w < 300;
  const P = printer(svg, small ? 0.75 : 0.5);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  const TOP = small ? 0 : 10, RAIL = small ? 15 : 12, sk = small ? 1.3 : 1;
  const c0 = RAIL + 3, c1 = W - RAIL - 3, cy0 = TOP + 3.5, cy1 = 96.5, cw = c1 - c0, ch = cy1 - cy0;
  const RX = 2 + (RAIL - 3) / 2, SX = W - RX;
  const toolY = i => TOP + 3.5 + (5.6 + 10 * i) * sk, inkY = i => TOP + 3.5 + (5.4 + 9 * i) * sk;
  s('rect', { x: -1, y: -1, width: f2(W + 2), height: 102, fill: '#EDF0FA' }, root);
  const ui = P.layer(root);
  if (!small) {
    P.shape(ui, 'rect', { x: -2, y: -2, width: f2(W + 4), height: TOP + 2 }, '#FFFFFF');
    P.line(ui, 'M9.2 6.8c0-3-3.2-3.9-5-2M3.6 2.6v2.4h2.4', 0.7);
    P.line(ui, 'M12.8 6.8c0-3 3.2-3.9 5-2M18.4 2.6v2.4h-2.4', 0.7);
    [0.9, 1.4, 2].forEach((r, i) => s('circle', { cx: f2(W / 2 + (i - 1) * 8), cy: 5, r, fill: BLUE }, ui.f));
    s('circle', { cx: f2(W / 2), cy: 5, r: 2.9, fill: 'none', stroke: BLUE, 'stroke-width': 0.5 }, ui.f);
    P.shape(ui, 'circle', { cx: f2(W - 7), cy: 5, r: 3.1 }, '#B57CEB', 0.5);
    for (const sd of [-1, 1]) s('circle', { cx: f2(W - 7 + sd * 1.1), cy: 4.8, r: 0.38, fill: BLUE }, ui.f);
  }
  P.shape(ui, 'rect', { x: 2, y: TOP + 3.5, width: RAIL - 3, height: f2(51.2 * sk), rx: 2.6 }, '#FFFFFF');
  P.shape(ui, 'rect', { x: f2(W - RAIL + 1), y: TOP + 3.5, width: RAIL - 3, height: f2(55.8 * sk), rx: 2.6 }, '#FFFFFF');
  const toolSel = sprite(ui);
  P.shape(toolSel.L, 'rect', { x: -3.9, y: -3.9, width: 7.8, height: 7.8, rx: 2 }, '#E5EFFF', 0.45);
  const ICONS = [
    L => P.shape(L, 'path', { d: 'M-3 3L-2.4 1.1 1.7-3 3-1.7-1.1 2.4Z' }, '#B57CEB', 0.45),
    L => { P.line(L, 'M2.8-2.8L-0.2 0.2', 1); P.shape(L, 'path', { d: 'M-0.4 0C1 1.4-0.6 3.4-2.9 2.9C-3.4 0.6-1.4-1-0.4 0Z' }, PINK, 0.45); },
    L => P.shape(L, 'rect', { x: -3, y: -1.6, width: 6, height: 3.2, rx: 0.9, transform: 'rotate(-35)' }, '#FF9CC8', 0.45),
    L => { P.shape(L, 'path', { d: 'M-2.6-1.2H2.2L1.6 3H-2Z' }, '#9DB4F5', 0.45); P.line(L, 'M-2.2-1.2Q-0.2-4.6 1.8-1.2', 0.45); P.shape(L, 'path', { d: 'M3.1 0.2q1 1.3 0 2q-1-0.7 0-2Z' }, '#9DB4F5', 0.4); },
    L => P.shape(L, 'path', { d: sparkD(3.3) }, YEL, 0.45),
  ];
  ICONS.forEach((fn, i) => { const sp = sprite(ui); sp.set(`translate(${f2(RX)} ${f2(toolY(i))}) scale(${sk})`); fn(sp.L); });
  INKS.forEach((c, i) => P.shape(ui, 'circle', { cx: f2(SX), cy: f2(inkY(i)), r: f2(2.8 * sk) }, c, 0.45));
  const inkSel = sprite(ui);
  s('circle', { r: f2(4.3 * sk), fill: 'none', stroke: BLUE, 'stroke-width': 0.8 }, inkSel.l);
  // the canvas on its pink plate
  s('rect', { x: f2(c0 + 1.2), y: f2(cy0 + 1.2), width: f2(cw), height: f2(ch), rx: 2, fill: MIS }, ui.f);
  P.shape(ui, 'rect', { x: f2(c0), y: f2(cy0), width: f2(cw), height: f2(ch), rx: 2 }, '#FFFFFF');
  if (!small) s('rect', { x: f2(c0), y: f2(cy0), width: f2(cw), height: f2(ch), rx: 2, fill: P.dots('#E6E9F6', 6, 0.42) }, ui.f);
  // the drawing: Piika in the mark's units, her yellow, her eye; the stamps and doodles in the picture's
  const k = Math.min((0.62 * ch) / 25.6, (0.42 * cw) / 24.8);
  const mx = (c0 + c1) / 2 - 16 * k, my = (cy0 + cy1) / 2 + 1 - 16.4 * k;
  const M2D = ([x, y]) => [mx + k * x, my + k * y];
  const at = ([fx, fy]) => [c0 + fx * cw, cy0 + fy * ch];
  const dr = P.layer(root, true);
  const pk = sprite(dr);
  pk.set(`translate(${f2(mx)} ${f2(my)}) scale(${k.toFixed(4)})`);
  const fillC = s('circle', { cx: 16, cy: 22, r: 0, fill: YEL, transform: 'translate(0.3 0.2)' }, s('g', { 'clip-path': P.clip(cp => s('rect', { x: 3.6, y: 7.8, width: 24.8, height: 18.2, rx: 5.4 }, cp)) }, pk.f));
  fillC.style.mixBlendMode = 'multiply';
  const eye = s('circle', { cx: K1_EYE[0], cy: K1_EYE[1], r: 0, fill: BLUE }, pk.f);
  const dash = (el, len) => { el.setAttribute('stroke-dasharray', `${f2(len + 1)} ${f2(len + 2)}`); return el; };
  const kEls = K1.map(st => dash(P.line(pk.L, st.d, 2.4), st.len));
  const STAMPS = [[[0.71, 0.13], PINK, 4.6], [[0.29, 0.27], '#FFD23F', 3.6], [[0.74, 0.66], '#FFD23F', 3], [[0.36, 0.07], PINK, 2.4], [[0.95, 0.62], PINK, 2.2]];
  const stamps = STAMPS.map(([slot, c, r]) => { const sp = sprite(dr); P.shape(sp.L, 'path', { d: sparkD(r) }, c, 0.5); return { sp, p: at(slot), t: 1e9 }; });
  const doodles = DOODLES.map(([ci, slot, strokes], j) => {
    const [ox, oy] = at(slot), sp = sprite(dr);
    sp.set(`translate(${f2(ox)} ${f2(oy)})`);
    const hl = strokes.map((pts, i) => handLine(pts, 0.12, 20 + j * 7 + i));
    return { ci, hl, map: ([x, y]) => [ox + x, oy + y], els: hl.map(st => dash(P.line(sp.L, st.d, small ? 1.9 : 1.5, INKS[ci]), st.len)) };
  });
  // her pencil: purple, its lead in the chosen colour
  const penL = P.layer(root, true);
  const pen = sprite(penL), penG = sprite(pen.L);
  P.shape(penG.L, 'rect', { x: -2, y: -23.4, width: 4, height: 3.2, rx: 1.2 }, PINK, 0.45);
  P.shape(penG.L, 'rect', { x: -2.1, y: -20.6, width: 4.2, height: 1.7 }, '#E2E6F5', 0.45);
  P.shape(penG.L, 'rect', { x: -2, y: -19, width: 4, height: 14, rx: 0.5 }, '#B57CEB', 0.45);
  s('path', { d: 'M-0.9-17.6V-6.6', stroke: '#FFFFFF', 'stroke-width': 0.8, 'stroke-linecap': 'round', opacity: 0.6 }, penG.f);
  P.shape(penG.L, 'path', { d: 'M-2-5L-0.75-1.8H0.75L2-5Z' }, '#FFE2B8', 0.45);
  const tip = s('path', { d: 'M-0.75-1.8L0 0L0.75-1.8Z', fill: BLUE }, penG.f);
  const clickRing = s('circle', { r: 1, fill: 'none', stroke: BLUE, 'stroke-width': 0.6 }, root);

  // the plan, built once: moves (pencil up), strokes, clicks; tools, inks, the fill and the stamps keyed to clicks
  const REST = [c1 - 9, cy1 - 10];
  const plan = [], reveal = [], tools = [[-1e9, 0]], inks = [[-1e9, 0]], clicks = [];
  let tt = 0.12, cur = REST, fillT = 1e9, eyeT = 1e9;
  const move = (to, d = 0.18) => {
    const from = cur;
    plan.push({ a: tt, b: tt + d, up: true, pos: q => { const e = E.io2(q); return [lerp(from[0], to[0], e), lerp(from[1], to[1], e) - 2.5 * arc4(q)]; } });
    cur = to; tt += d;
  };
  const stroke = (st, map, el, d) => {
    move(map(st.pts[0]), 0.1);
    plan.push({ a: tt, b: tt + d, up: false, pos: q => map(along(st, q)) });
    reveal.push({ el, len: st.len, a: tt, b: tt + d });
    cur = map(st.pts[st.pts.length - 1]); tt += d;
  };
  const click = (to, then) => { move(to); clicks.push([tt, to]); plan.push({ a: tt, b: tt + 0.1, up: false, pos: () => to }); then(tt); tt += 0.1; };
  const toolAt = i => [RX, toolY(i)], inkAt = i => [SX, inkY(i)];
  stroke(K1[0], M2D, kEls[0], 0.7);
  stroke(K1[1], M2D, kEls[1], 0.24);
  stroke(K1[2], M2D, kEls[2], 0.1);
  stroke(K1[3], M2D, kEls[3], 0.1);
  { const c = M2D(K1_EYE); move(c, 0.1); eyeT = tt; plan.push({ a: tt, b: tt + 0.12, up: false, pos: q => [c[0] + 0.5 * k * Math.cos(q * 9), c[1] + 0.5 * k * Math.sin(q * 9)] }); tt += 0.12; }
  stroke(K1[4], M2D, kEls[4], 0.18);
  click(toolAt(3), t => tools.push([t, 3]));
  click(inkAt(2), t => inks.push([t, 2]));
  click(M2D([16, 22]), t => { fillT = t; });
  click(toolAt(4), t => tools.push([t, 4]));
  click(inkAt(1), t => inks.push([t, 1]));
  click(stamps[0].p, t => { stamps[0].t = t; });
  click(inkAt(2), t => inks.push([t, 2]));
  click(stamps[1].p, t => { stamps[1].t = t; });
  click(stamps[2].p, t => { stamps[2].t = t; });
  click(toolAt(0), t => tools.push([t, 0]));
  let ink = 2;
  for (const d of doodles) {
    if (d.ci !== ink) { const ci = d.ci; click(inkAt(ci), t => inks.push([t, ci])); ink = ci; }
    d.hl.forEach((st, j) => stroke(st, d.map, d.els[j], Math.max(0.08, st.len * 0.016)));
    tt += 0.1;
  }
  click(toolAt(4), t => tools.push([t, 4]));
  click(inkAt(1), t => inks.push([t, 1]));
  click(stamps[3].p, t => { stamps[3].t = t; });
  click(stamps[4].p, t => { stamps[4].t = t; });
  move(REST, 0.45);
  const END = tt;
  const lastOf = (list, lt) => { let v = list[0]; for (const e of list) if (e[0] <= lt) v = e; return v; };

  const api = {
    set(t) {
      P.step(t);
      const lt = t - t0;
      for (const r of reveal) {
        const q = clamp((lt - r.a) / (r.b - r.a));
        show(r.el, q > 0);
        if (q > 0) r.el.setAttribute('stroke-dashoffset', f2((r.len + 1) * (1 - q)));
      }
      eye.setAttribute('r', f2(K1_EYE_R * E.out2(clamp((lt - eyeT) / 0.12))));
      show(fillC, lt >= fillT);
      if (lt >= fillT) fillC.setAttribute('r', f2(22 * E.out2(clamp((lt - fillT) / 0.5))));
      stamps.forEach((st, i) => {
        const on = lt >= st.t;
        st.sp.set(on ? `translate(${f2(st.p[0])} ${f2(st.p[1])}) rotate(${f2(12 * Math.sin(t * 1.1 + i))}) scale(${f2(spring(lt - st.t, 0.38, 3.2) * (1 + 0.08 * Math.sin(t * 4.4 + i * 2)))})` : '', on);
      });
      const [tT, tool] = lastOf(tools, lt), [iT, ci] = lastOf(inks, lt);
      const popT = q => (q < 0.35 ? 0.8 + 0.2 * spring(q, 0.4, 4) : 1);
      const [tx, ty] = toolAt(tool), [ix, iy] = inkAt(ci);
      toolSel.set(`translate(${f2(tx)} ${f2(ty)}) scale(${f2(sk * popT(lt - tT))})`);
      inkSel.set(`translate(${f2(ix)} ${f2(iy)}) scale(${f2(popT(lt - iT))})`);
      tip.setAttribute('fill', INKS[ci]);
      // the pencil: where the plan has it (lifted between strokes), resting with a small bob when done
      let pos = REST, up = true;
      if (lt >= END) pos = [REST[0] + 0.8 * Math.sin(t * 1.3), REST[1] + 0.6 * Math.sin(t * 1.9)];
      else for (const it of plan) { if (it.a > lt) break; const q = clamp((lt - it.a) / (it.b - it.a)); pos = it.pos(q); up = it.up && q < 1; }
      pen.set(`translate(${f2(pos[0])} ${f2(pos[1])})`);
      penG.set(`translate(0 ${up ? -1.2 : 0}) rotate(28) scale(${sk})`);
      let ck = null;
      for (const c of clicks) if (c[0] <= lt && lt - c[0] < 0.3) ck = c;
      show(clickRing, !!ck);
      if (ck) { const q = (lt - ck[0]) / 0.3; clickRing.setAttribute('cx', f2(ck[1][0])); clickRing.setAttribute('cy', f2(ck[1][1])); clickRing.setAttribute('r', f2(1.2 + 4 * E.out2(q))); clickRing.setAttribute('opacity', f2(1 - q)); }
    },
  };
  return api;
}

// ---------------------------------------------------------------- 叠叠塔: 小圆's stacking game
const BLOCKS = ['#FF7EB6', '#FFD23F', '#4FCB7E', '#5E92F2', '#B57CEB', '#FF8A4C'];
/**
 * 小圆's phone game (F-main's own; S-kit's stays with the older films): blocks with little faces swing on a hook and
 * drop onto the tower on the beat from t0 + 0.5, one a beat; every third lands dead centre (a ring and sparkles); the
 * tower sways and squashes as each lands; the camera climbs with it through a sky that turns from day blue past the
 * sun to evening pink and lilac, with clouds, birds, a balloon, then stars and a moon; the score counts the blocks.
 * Units: 100 to the picture's width.
 */
export function stackPic(svg, w, hh, t0) {
  const u = w / 100, H = hh / u, small = w < 120;
  const P = printer(svg, small ? 1.2 : 0.6);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  const GY = H - 20, BH = 11, BW = 46, N0 = 5, STEP = 0.5, POOL = 24, TOPY = 0.5 * H, PIV = -10, R = 0.27 * H - PIV;
  const skyId = P.uid(), grad = s('linearGradient', { id: skyId, gradientUnits: 'userSpaceOnUse', x1: 0, y1: f2(GY), x2: 0, y2: f2(GY - 1400) }, P.defs);
  for (const [o, c] of [[0, '#CFEBFF'], [0.2, '#DAE5FF'], [0.38, '#FFE2EE'], [0.55, '#FFEAD8'], [0.74, '#EADCFF'], [1, '#CDC6F5']]) s('stop', { offset: o, 'stop-color': c }, grad);
  const sky = s('rect', { x: -2, y: f2(GY - 1500), width: 104, height: f2(1500 + H + 10), fill: `url(#${skyId})` }, root);
  const stars = Array.from({ length: 11 }, (_, i) => ({ el: s('path', { d: sparkD(1 + (i % 3) * 0.55), fill: '#FFF7CC' }, root), x: ((i * 37) % 94) + 3, y: (i * 61) % 240 }));
  const sun = s('g', {}, root);
  s('circle', { cx: 74.8, cy: f2(0.2 * H + 0.6), r: 9, fill: PINK, opacity: 0.45 }, sun);
  s('circle', { cx: 74, cy: f2(0.2 * H), r: 9, fill: YEL }, sun);
  const skyL = P.layer(root);
  const moon = sprite(skyL);
  P.shape(moon.L, 'path', { d: 'M0-7A7 7 0 1 0 0 7A9 9 0 0 1 0-7Z' }, YEL);
  const clouds = Array.from({ length: 6 }, (_, i) => {
    const sp = sprite(skyL);
    P.shape(sp.L, 'path', { d: cloudD(0, 0, 1.25 + (i % 3) * 0.2) }, '#FFFFFF');
    return { sp, x: [6, 58, 28, 80, 12, 50][i], y: [22, 62, 104, 146, 186, 226][i], v: 1 + (i % 3) * 0.45 };
  });
  const balloon = sprite(skyL);
  if (!small) {
    P.shape(balloon.L, 'path', { d: 'M0-9C6-9 8.2-3.4 6.2 1C5 3.4 2.2 5 1.5 6.4H-1.5C-2.2 5-5 3.4-6.2 1C-8.2-3.4-6-9 0-9Z' }, '#FFB3D1');
    s('path', { d: 'M0-9C2.8-6 2.8 2.6 1.5 6.4M0-9C-2.8-6-2.8 2.6-1.5 6.4', fill: 'none', stroke: '#FFE680', 'stroke-width': 1.6 }, balloon.f);
    P.line(balloon.L, 'M-1.4 6.4L-1.6 9M1.4 6.4L1.6 9', 0.4);
    P.shape(balloon.L, 'rect', { x: -2, y: 9, width: 4, height: 3, rx: 0.6 }, '#F5B47E', 0.45);
  }
  const birds = small ? [] : [0, 1].map(() => s('path', { d: '', fill: 'none', stroke: BLUE, 'stroke-width': 0.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, root));
  // the ground at the start: far pink mesas, near bushes, grass over brick earth (the game's), a few flowers
  const far = sprite(P.layer(root));
  P.shape(far.L, 'path', { d: `M-2 ${f2(GY)}L6 ${f2(GY - 24)}Q16 ${f2(GY - 31)} 27 ${f2(GY - 25)}L36 ${f2(GY - 8)}L46 ${f2(GY - 14)}Q58 ${f2(GY - 34)} 70 ${f2(GY - 26)}L80 ${f2(GY - 6)}L90 ${f2(GY - 18)}Q97 ${f2(GY - 24)} 104 ${f2(GY - 16)}V${f2(GY + 4)}H-2Z` }, '#FBD3E9');
  const mid = sprite(P.layer(root));
  { let d = `M-2 ${f2(GY)}`; for (let i = 0; i < 8; i++) d += `a${f2(6 + (i % 3) * 1.6)} ${f2(6 + (i % 3) * 1.6)} 0 0 1 13.5 0`; P.shape(mid.L, 'path', { d: `${d}V${f2(GY + 4)}H-2Z` }, '#C3ECCD'); }
  const ground = sprite(P.layer(root));
  { const pid = P.uid(), pat = s('pattern', { id: pid, width: 12, height: 8, patternUnits: 'userSpaceOnUse' }, P.defs);
    s('rect', { width: 12, height: 8, fill: '#F6B065' }, pat);
    s('path', { d: 'M0 4H12M3 0V4M9 4V8', stroke: '#D98546', 'stroke-width': 0.45, fill: 'none' }, pat);
    s('circle', { cx: 7, cy: 1.8, r: 0.55, fill: '#D98546' }, pat);
    P.shape(ground.L, 'rect', { x: -2, y: f2(GY), width: 104, height: 60 }, `url(#${pid})`, 0);
    P.shape(ground.L, 'rect', { x: -2, y: f2(GY), width: 104, height: 3.4 }, '#97DD73', 0);
    P.line(ground.L, `M-2 ${f2(GY)}H102M-2 ${f2(GY + 3.4)}H102`);
    for (const [x, c] of [[9, PINK], [16, YEL], [84, PINK], [91, '#FFFFFF']]) { s('circle', { cx: x, cy: f2(GY - 1), r: 1.3, fill: c, stroke: BLUE, 'stroke-width': 0.35 }, ground.f); s('circle', { cx: x, cy: f2(GY - 1), r: 0.45, fill: '#FFF6C2' }, ground.f); } }
  // the blocks, the hook that brings each one, the rope
  const bL = P.layer(root);
  const rope = P.line(bL, '', 0.7);
  const sling = sprite(bL);
  P.line(sling.L, 'M0 0L-15 6.8M0 0L15 6.8', 0.55);
  P.shape(sling.L, 'circle', { cx: 0, cy: -1.2, r: 1.4 }, '#FFFFFF', 0.55);
  const EY = ['dot', 'happy', 'squeeze', 'closed'];
  const blocks = Array.from({ length: POOL }, (_, j) => {
    const sp = sprite(bL);
    P.shape(sp.L, 'rect', { x: -BW / 2, y: -BH / 2, width: BW, height: BH, rx: 2.6 }, BLOCKS[j % 6]);
    s('rect', { x: -BW / 2 + 1.4, y: BH / 2 - 3.2, width: BW - 2.8, height: 2.2, rx: 1.1, fill: BLUE, opacity: 0.12 }, sp.f);
    s('path', { d: `M${-BW / 2 + 3.4} ${-BH / 2 + 2.2}H${BW / 2 - 13}`, stroke: '#FFFFFF', 'stroke-width': 1.3, 'stroke-linecap': 'round', opacity: 0.75 }, sp.f);
    s('circle', { cx: BW / 2 - 9.6, cy: -BH / 2 + 2.2, r: 0.65, fill: '#FFFFFF', opacity: 0.75 }, sp.f);
    if (small) return { sp };
    for (const sd of [-1, 1]) s('ellipse', { cx: sd * 8.4, cy: 1.5, rx: 2.1, ry: 1.15, fill: PINK, opacity: 0.55 }, sp.f);
    const eyes = [-1, 1].map(sd => {
      const f = s('g', {}, sp.f), l = s('g', {}, sp.l), k = {};
      k.dot = s('g', {}, f);
      s('ellipse', { rx: 1.2, ry: 1.5, fill: BLUE }, k.dot);
      s('circle', { cx: -0.4, cy: -0.55, r: 0.45, fill: '#FFFFFF' }, k.dot);
      k.happy = P.line({ l }, 'M-1.5 0.5Q0-1.4 1.5 0.5', 0.75);
      k.squeeze = P.line({ l }, sd < 0 ? 'M-1.2-1.3 1 0-1.2 1.3' : 'M1.2-1.3-1 0 1.2 1.3', 0.75);
      k.closed = P.line({ l }, 'M-1.5-0.3Q0 1.2 1.5-0.3', 0.75);
      return { f, l, k, sd };
    });
    const smile = P.line(sp.L, 'M-1.4 1.6Q0 2.9 1.4 1.6', 0.7);
    const oh = s('ellipse', { cx: 0, cy: 2.2, rx: 0.9, ry: 1.1, fill: BLUE }, sp.f);
    return { sp, eyes, smile, oh, ce: '', cm: '' };
  });
  const face = (b, e, m, look, blink) => {
    if (!b.eyes) return;
    b.eyes.forEach(ey => { const tr = `translate(${f2(ey.sd * 4.6)} ${f2(-0.6 + look)}) scale(1 ${f2(1 - 0.9 * blink)})`; ey.f.setAttribute('transform', tr); ey.l.setAttribute('transform', tr); });
    if (e !== b.ce) { for (const ey of b.eyes) for (const q of EY) show(ey.k[q], q === e); b.ce = e; }
    if (m !== b.cm) { show(b.smile, m === 'smile'); show(b.oh, m === 'o'); b.cm = m; }
  };
  // a perfect landing's ring and sparkles; the dust of every landing
  const fxL = P.layer(root, true);
  const pSparks = Array.from({ length: 6 }, (_, i) => { const sp = sprite(fxL); P.shape(sp.L, 'path', { d: sparkD(2.6) }, i % 2 ? YEL : PINK, 0.45); return sp; });
  const pRing = s('circle', { r: 1, fill: 'none', stroke: '#FFFFFF', 'stroke-width': 1.6 }, root);
  const puffs = [0, 1].map(() => s('circle', { r: 1, fill: '#FFFFFF', stroke: BLUE, 'stroke-width': 0.4 }, root));
  // the HUD, below a phone's camera hole and the share badge in its corner: the score in the middle (the film's
  // type, blue over its pink offset, as the game's count), the perfect stars on the left, pause on the right
  let hud = null;
  if (!small) {
    const hg = s('g', {}, root);
    const pb = s('g', { transform: 'translate(88.5 16)' }, hg);
    s('rect', { x: -4.3, y: -4.3, width: 8.6, height: 8.6, rx: 2.4, fill: '#FFFFFF', stroke: BLUE, 'stroke-width': 0.7 }, pb);
    for (const x of [-2, 0.6]) s('rect', { x, y: -2.3, width: 1.4, height: 4.6, rx: 0.6, fill: BLUE }, pb);
    const sc = s('g', {}, hg);
    const tx = (fill, dx, dy) => s('text', { x: f2(dx), y: f2(dy), 'text-anchor': 'middle', 'font-family': F.ui, 'font-weight': 900, 'font-size': 13, fill }, sc);
    const scS = tx('rgba(255,79,168,.85)', 0.7, 0.5), scT = tx(BLUE, 0, 0);
    const pc = s('g', { transform: 'translate(10 25.5)' }, hg);
    s('path', { d: star(3.4, 1.5, 5), fill: YEL, stroke: BLUE, 'stroke-width': 0.6, 'stroke-linejoin': 'round' }, pc);
    const pcT = s('text', { x: 4.6, y: 2.2, 'text-anchor': 'start', 'font-family': F.ui, 'font-weight': 900, 'font-size': 6.4, fill: BLUE }, pc);
    hud = { sc, scS, scT, pcT, n: -1, p: -1 };
  }
  const perfect = i => i >= N0 && (i - N0) % 3 === 2;
  const offOf = i => (perfect(i) ? 0 : (mod(i * 7919, 9) - 4) * 0.85);
  const camT = c => Math.max(0, c * BH - (GY - TOPY));
  // the swing passes the middle at each release (a quarter beat past the half beat) and its ends at each new block
  const theta = lt => 0.55 * Math.sin(TAU * (lt - 0.275));
  return {
    set(t) {
      P.step(t);
      const lt = t - t0, k = Math.floor(lt / STEP), q = lt < 0 ? 0 : lt / STEP - k;
      const n = N0 + Math.max(0, k), tl = n > N0 ? (n - N0) * STEP : -9;
      const cam = n > N0 ? lerp(camT(n - 1), camT(n), E.io2(clamp((lt - tl) / 0.35))) : camT(N0);
      sky.setAttribute('transform', `translate(0 ${f2(cam)})`);
      sun.setAttribute('transform', `translate(0 ${f2(cam * 0.3)})`);
      const night = clamp((cam - 420) / 260);
      stars.forEach((st, i) => {
        show(st.el, night > 0.02);
        if (night > 0.02) { st.el.setAttribute('transform', `translate(${f2(st.x)} ${f2(mod(st.y + cam * 0.3, 240) - 12)}) scale(${f2(0.7 + 0.3 * Math.sin(t * 3 + i * 1.7))})`); st.el.setAttribute('opacity', f2(night)); }
      });
      const my = -40 + (cam - 560) * 0.35;
      moon.set(`translate(80 ${f2(my)})`, my > -12 && my < H + 12);
      clouds.forEach(c => c.sp.set(`translate(${f2(mod(c.x + lt * c.v + 30, 140) - 30)} ${f2(mod(c.y + cam * 0.55, 250) - 24)})`));
      const by = -60 + (cam - 120) * 0.9;
      balloon.set(`translate(${f2(24 + 5 * Math.sin(lt * 0.5))} ${f2(by)}) rotate(${f2(4 * Math.sin(lt * 0.9))})`, !small && by > -30 && by < H + 30);
      const bv = clamp((cam - 60) / 80) * (1 - clamp((cam - 620) / 120));
      birds.forEach((b, i) => {
        show(b, bv > 0.05);
        if (bv <= 0.05) return;
        const x = mod(lt * 9 + i * 57, 150) - 25, y = 26 + i * 22 + 2.5 * Math.sin(lt * 2.6 + i), up = Math.floor(t * 7 + i) % 2 ? -1.8 : 0.4;
        b.setAttribute('d', `M${f2(x - 2.6)} ${f2(y - (up < 0 ? 0 : 1.2))}Q${f2(x - 1.3)} ${f2(y + up)} ${f2(x)} ${f2(y)}Q${f2(x + 1.3)} ${f2(y + up)} ${f2(x + 2.6)} ${f2(y - (up < 0 ? 0 : 1.2))}`);
        b.setAttribute('opacity', f2(bv));
      });
      far.set(`translate(0 ${f2(cam * 0.45)})`, cam * 0.45 < 40);
      mid.set(`translate(0 ${f2(cam * 0.75)})`, cam * 0.75 < 30);
      ground.set(`translate(0 ${f2(cam)})`, cam < 25);
      // the tower: the slot j shows the block of index i ≡ j (mod POOL) nearest the top; the top's is on the hook
      const sway = n > N0 ? ring(lt, tl, 2, 0.28, 3) : 0;
      let hang = blocks[0];
      for (let j = 0; j < POOL; j++) {
        const i = n - mod(n - j, POOL), b = blocks[j];
        if (i === n) { hang = b; continue; }
        const sy = GY - (i * BH + BH / 2) + cam;
        if (i < 0 || sy < -BH || sy > H + BH) { b.sp.set('', false); continue; }
        const depth = n - 1 - i, dx = sway * Math.max(0, 1 - depth / 6);
        const sq = depth === 0 && n > N0 ? landSq(lt, tl, 0.2, 0.32, 4) : 1;
        b.sp.set(`translate(${f2(50 + offOf(i) + dx)} ${f2(sy + (BH / 2) * (1 - sq))}) scale(${f2(1 / Math.sqrt(sq))} ${f2(sq)})`);
        let e = ['dot', 'happy', 'dot', 'closed'][j % 4], m = 'smile';
        if (depth === 0 && lt - tl < 0.3) { e = 'squeeze'; m = 'o'; }
        else if (depth === 0 && perfect(i) && lt - tl < 1.6) { e = 'happy'; m = 'o'; }
        else if (depth === 1 && lt - tl < 0.22) e = 'squeeze';
        face(b, e, m, 0, e === 'dot' && mod(t + j * 0.37, 3.1) < 0.12 ? 1 : 0);
      }
      if (lt < 0 || q < 0.55) {
        // on the hook: it comes down at the start of the beat at one end of the swing, swings to the middle
        const th = theta(lt), drop = lt < 0 ? 0 : -48 * (1 - E.out3(clamp(q / 0.16)));
        const ex = 50 + R * Math.sin(th), ey = PIV + R * Math.cos(th) + drop, trn = `translate(${f2(ex)} ${f2(ey)}) rotate(${f2((-th * 180) / Math.PI)})`;
        sling.set(trn);
        hang.sp.set(`${trn} translate(0 ${f2(6.6 + BH / 2)})`);
        rope.setAttribute('d', `M50 ${PIV}L${f2(ex)} ${f2(ey - 2.4)}`);
        face(hang, 'dot', 'smile', 0.45, 0);
      } else {
        // let go at the middle: it falls onto the tower and lands on the beat; the hook goes back up
        const f = (q - 0.55) / 0.45, yr = PIV + R + 6.6 + BH / 2, yl = GY - (n * BH + BH / 2) + cam;
        hang.sp.set(`translate(${f2(lerp(50, 50 + offOf(n), f))} ${f2(lerp(yr, yl, E.in2(f)))})`);
        const hy = PIV + R - 60 * E.in2(clamp(f / 0.6));
        sling.set(`translate(50 ${f2(hy)})`);
        rope.setAttribute('d', `M50 ${PIV}L50 ${f2(hy - 2.4)}`);
        face(hang, 'squeeze', 'o', 0, 0);
      }
      // the landing's dust; a perfect one's ring and sparkles
      const lx = 50 + offOf(n - 1), ly = GY - ((n - 1) * BH + BH / 2) + cam;
      const dq = n > N0 ? (lt - tl) / 0.32 : 9;
      puffs.forEach((p, i) => {
        const on = dq >= 0 && dq < 1;
        show(p, on);
        if (on) { p.setAttribute('cx', f2(lx + (i ? 1 : -1) * (BW / 2 + 1 + 5 * E.out2(dq)))); p.setAttribute('cy', f2(ly + BH / 2 - 1 - 2 * dq)); p.setAttribute('r', f2(1 + 2.2 * dq)); p.setAttribute('opacity', f2(1 - dq)); }
      });
      const pf = n > N0 && perfect(n - 1) ? (lt - tl) / 0.7 : 9, pOn = pf >= 0 && pf < 1;
      show(pRing, pOn);
      if (pOn) { pRing.setAttribute('cx', f2(lx)); pRing.setAttribute('cy', f2(ly)); pRing.setAttribute('r', f2(8 + 30 * E.out2(pf))); pRing.setAttribute('opacity', f2(1 - pf)); }
      pSparks.forEach((sp, i) => {
        if (!pOn) { sp.set('', false); return; }
        const a = rad(i * 60 + 30), d = 10 + 24 * E.out2(pf);
        sp.set(`translate(${f2(lx + Math.cos(a) * d * 1.3)} ${f2(ly + Math.sin(a) * d * 0.8)}) rotate(${f2(pf * 120)}) scale(${f2(1.2 * (1 - pf * 0.6))})`);
      });
      if (hud) {
        if (n !== hud.n) { hud.scT.textContent = hud.scS.textContent = String(n); hud.n = n; }
        const pn = Math.floor((n - N0) / 3);
        if (pn !== hud.p) { hud.pcT.textContent = String(pn); hud.p = pn; }
        hud.sc.setAttribute('transform', `translate(50 28) scale(${f2(n > N0 && lt - tl < 0.3 ? 1 + 0.28 * (1 - E.out2((lt - tl) / 0.3)) : 1)})`);
      }
    },
  };
}

// ---------------------------------------------------------------- 猫猫追毛线: the cartoon the room watches together
const FUR = '#FFB466', FUR_D = '#F29A50', STRIPE = '#EE8A3A', CREAM = '#FFEBCF', CAT_EYE = '#2A2346', NOSE = '#FF8FB1', YARN = '#FF7BAC';
const LEG = 'M-1.7 0h3.4v5.6a1.7 1.7 0 0 1-3.4 0Z';
const CAT_BODY = 'M-11.5-9C-11.5-14.5-5-16.2 1-15.8C7.5-15.4 11.5-13 11.5-9.2C11.5-4.8 7.6-3.4 1-3.4C-5.6-3.4-11.5-4-11.5-9Z';
/**
 * A cat's head in the layer L, its centre at 0 0: ears whose line stops at the head, the head with its tabby marks,
 * muzzle, nose, blush, whiskers, eyes (round | big | happy | closed) and mouth (w | open). ox turns the face toward
 * the right (a three-quarter view). set(eyes, mouth, blink).
 */
function catHead(P, L, ox, lw) {
  const ell = a => [8.8 * Math.cos(rad(a)), 7.8 * Math.sin(rad(a))];
  const turn = ox ? 12 : 0;
  for (const [a1, a2, tip] of [[-155 + turn, -108 + turn, [-7.4 + ox * 0.9, -12.6]], [-72 + turn, -25 + turn, [7.4 + ox * 0.7, -12.6]]]) {
    const p1 = ell(a1), p2 = ell(a2), c = [(p1[0] + p2[0] + tip[0]) / 3, (p1[1] + p2[1] + tip[1]) / 3];
    const d = `M${f2(p1[0])} ${f2(p1[1])}L${f2(tip[0])} ${f2(tip[1])}L${f2(p2[0])} ${f2(p2[1])}`;
    P.shape(L, 'path', { d: `${d}Z` }, FUR, 0);
    const inner = [p1, tip, p2].map(([x, y]) => [lerp(c[0], x, 0.55), lerp(c[1], y, 0.55) + 0.6]);
    s('path', { d: `M${inner.map(([x, y]) => `${f2(x)} ${f2(y)}`).join('L')}Z`, fill: NOSE, opacity: 0.85 }, L.f);
    P.line(L, d, lw);
  }
  P.shape(L, 'ellipse', { rx: 8.8, ry: 7.8 }, FUR, lw);
  s('path', { d: `M${f2(ox - 1.8)}-7.4v2.2M${f2(ox)}-7.9v2.6M${f2(ox + 1.8)}-7.4v2.2`, stroke: STRIPE, 'stroke-width': 0.9, 'stroke-linecap': 'round' }, L.f);
  s('ellipse', { cx: -3.6 + ox * 0.3, cy: -4.6, rx: 2.6, ry: 1.3, fill: '#FFFFFF', opacity: 0.45, transform: `rotate(-24 ${f2(-3.6 + ox * 0.3)} -4.6)` }, L.f);
  for (const sd of [-1, 1]) s('ellipse', { cx: f2(ox + sd * 1.8), cy: 2.6, rx: 2.3, ry: 1.7, fill: CREAM }, L.f);
  for (const sd of [-1, 1]) s('ellipse', { cx: f2(ox + sd * 6), cy: 2.4, rx: 1.9, ry: 1.05, fill: PINK, opacity: 0.55 }, L.f);
  s('path', { d: `M${f2(ox - 1)} 0.5h2l-1 1.1Z`, fill: NOSE, stroke: NOSE, 'stroke-width': 0.6, 'stroke-linejoin': 'round' }, L.f);
  P.line(L, `M${f2(ox + 4.4)} 1.8l5.2-1.1M${f2(ox + 4.4)} 2.9l5.4 0.4M${f2(ox - 4.4)} 1.8l-5.2-1.1M${f2(ox - 4.4)} 2.9l-5.4 0.4`, 0.3);
  const EYS = ['round', 'big', 'happy', 'closed'];
  const eyes = [-1, 1].map(sd => {
    const f = s('g', {}, L.f), l = s('g', {}, L.l), k = {}, far = ox && sd < 0 ? 0.88 : 1;
    f.setAttribute('transform', `translate(${f2(ox + sd * 3.9)} -1.4) scale(${far})`); l.setAttribute('transform', f.getAttribute('transform'));
    k.round = s('g', {}, f);
    s('ellipse', { rx: 1.8, ry: 2.3, fill: CAT_EYE }, k.round);
    s('circle', { cx: -0.5, cy: -0.9, r: 0.7, fill: '#FFFFFF' }, k.round);
    s('circle', { cx: 0.55, cy: 0.8, r: 0.32, fill: '#FFFFFF' }, k.round);
    k.big = s('g', {}, f);
    s('ellipse', { rx: 2.3, ry: 2.8, fill: CAT_EYE }, k.big);
    s('circle', { cx: -0.6, cy: -1.1, r: 0.95, fill: '#FFFFFF' }, k.big);
    s('circle', { cx: 0.7, cy: 1, r: 0.45, fill: '#FFFFFF' }, k.big);
    k.happy = P.line({ l }, 'M-1.8 0.6Q0-1.6 1.8 0.6', 0.6);
    k.closed = P.line({ l }, 'M-1.8-0.3Q0 1.3 1.8-0.3', 0.6);
    return { f, l, k, base: f.getAttribute('transform') };
  });
  const mW = P.line(L, `M${f2(ox - 2)} 2.9q1 1.1 2 0q1 1.1 2 0`, 0.45);
  const mO = s('g', {}, L.f);
  s('ellipse', { cx: f2(ox), cy: 3.7, rx: 1.3, ry: 1.5, fill: CAT_EYE }, mO);
  s('ellipse', { cx: f2(ox), cy: 4.5, rx: 0.8, ry: 0.5, fill: NOSE }, mO);
  let ce = '', cm = '';
  return {
    set(e, m, blink = 0) {
      for (const ey of eyes) { const tr = `${ey.base} scale(1 ${f2(1 - 0.9 * blink)})`; ey.f.setAttribute('transform', tr); ey.l.setAttribute('transform', tr); }
      if (e !== ce) { for (const ey of eyes) for (const q of EYS) show(ey.k[q], q === e); ce = e; }
      if (m !== cm) { show(mW, m === 'w'); show(mO, m === 'open'); cm = m; }
    },
  };
}
/** The tail as three lines (its outline, its fur, its rings) along one path. */
const tailLines = (P, L) => {
  const o = P.line(L, '', 4.6), f = P.line(L, '', 3.1, FUR), r = P.line(L, '', 3.1, STRIPE);
  r.setAttribute('stroke-dasharray', '1.2 2.4'); r.setAttribute('stroke-linecap', 'butt');
  return d => { o.setAttribute('d', d); f.setAttribute('d', d); r.setAttribute('d', d); };
};

/**
 * The cat cartoon the room watches together: a cosy room (a window with curtains, sky and a drifting cloud, a fish
 * picture, a shelf, a big plant, a wooden floor, a rug, the window's light), a ginger cat with socks and big eyes, the
 * yarn rolling and unravelling. The cat chases it, crouches with a wiggle, pounces (frozen mid-air on the pause at
 * v 1.0) as the yarn bounces into the box; after the seek (v 3.0) the box rocks, the cat peeks out with the yarn on its
 * head, its tail waving and hearts rising, and from v 5.5 it ducks and pops up again. Every motion follows the
 * video's time v, so the pause holds it. vt(t) is the video's time; the player's pause mark and seek bar are as they
 * were. Units: 100 to the picture's height.
 */
export function catVideo(svg, w, hh) {
  const u = hh / 100, W = w / u, small = w < 300;
  const P = printer(svg, small ? 0.75 : 0.5);
  const LWC = small ? 0.9 : 0.7;
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  // the cat and the box are drawn in their own units and shown CK and BK times larger; B2 is a box point in the room
  const FLOOR = 62, GND = 80, bx = 0.74 * W, by = 81, CK = 1.25, BK = 1.25;
  const B2 = (dx, dy) => [bx + dx * BK, by + dy * BK];
  // the wall, the floor and its boards, the window's light on the floor
  s('rect', { x: -1, y: -1, width: f2(W + 2), height: FLOOR + 1, fill: '#FFF1DC' }, root);
  if (!small) for (let x = 4; x < W; x += 14) s('rect', { x: f2(x), y: -1, width: 6, height: FLOOR + 1, fill: '#FFE9CF' }, root);
  s('rect', { x: -1, y: FLOOR, width: f2(W + 2), height: 39, fill: '#F7C996' }, root);
  for (const [y, gap] of [[67, 30], [73.5, 34], [81, 38], [90, 44]]) {
    s('path', { d: `M-1 ${y}H${f2(W + 1)}`, stroke: '#E6AC70', 'stroke-width': 0.5 }, root);
    for (let x = (y * 7) % gap; x < W; x += gap) s('path', { d: `M${f2(x)} ${y}V${f2(Math.min(100, y + (y < 70 ? 6.5 : y < 80 ? 7.5 : 9)))}`, stroke: '#E6AC70', 'stroke-width': 0.5 }, root);
  }
  const wx = 0.1 * W, ww = clamp(0.24 * W, 30, 44), wy = 9, wh = 37;
  s('path', { d: `M${f2(wx + 3)} ${FLOOR}H${f2(wx + ww - 3)}L${f2(wx + ww + 16)} 101H${f2(wx + 10)}Z`, fill: '#FFF6DE', opacity: 0.55 }, root);
  const room = P.layer(root);
  // the window: the sky with far roofs and a cloud, the frame, the sill
  const pane = s('g', { 'clip-path': P.clip(cp => s('rect', { x: f2(wx), y: wy, width: f2(ww), height: wh }, cp)) }, room.f);
  s('rect', { x: f2(wx), y: wy, width: f2(ww), height: wh, fill: '#CFEBFF' }, pane);
  s('circle', { cx: f2(wx + ww * 0.74), cy: wy + 9, r: 4.4, fill: '#FFF3B0' }, pane);
  s('path', { d: `M${f2(wx)} ${wy + wh}V${wy + 27}h6l3-4 3 4h5v-6l4-3.5 4 3.5v6h8l3-3 3 3h${f2(ww)}V${wy + wh}Z`, fill: '#E4D8FF' }, pane);
  const wCloud = s('path', { d: cloudD(0, 0, 0.95), fill: '#FFFFFF' }, pane);
  P.shape(room, 'path', { d: `M${f2(wx - 2.4)} ${wy - 2.4}h${f2(ww + 4.8)}v${wh + 4.8}h${f2(-ww - 4.8)}ZM${f2(wx)} ${wy}v${wh}h${f2(ww)}v${-wh}Z`, 'fill-rule': 'evenodd' }, '#FFFFFF');
  P.shape(room, 'rect', { x: f2(wx + ww / 2 - 0.8), y: wy, width: 1.6, height: wh }, '#FFFFFF');
  P.shape(room, 'rect', { x: f2(wx), y: f2(wy + wh * 0.45 - 0.8), width: f2(ww), height: 1.6 }, '#FFFFFF');
  P.shape(room, 'rect', { x: f2(wx - 4.5), y: wy + wh + 2.4, width: f2(ww + 9), height: 2.6, rx: 0.8 }, '#FFFFFF');
  if (!small) {
    // a picture of a fish; a shelf with books and a small cactus, above the box
    const fx = 0.47 * W;
    P.shape(room, 'rect', { x: f2(fx - 7), y: 13, width: 14, height: 11, rx: 0.8 }, '#FFFFFF');
    s('rect', { x: f2(fx - 5.4), y: 14.6, width: 10.8, height: 7.8, fill: '#D6F0FF' }, room.f);
    P.shape(room, 'path', { d: `M${f2(fx - 3.6)} 18.5q3.2-3.4 6.2 0q-3 3.4-6.2 0ZM${f2(fx + 2.4)} 18.5l2-1.8v3.6Z` }, '#FF9F5A', 0.4);
    s('circle', { cx: f2(fx - 1.6), cy: 18.1, r: 0.45, fill: BLUE }, room.f);
    for (const [dx, dy, r] of [[-4.2, 16.2, 0.6], [-4.8, 17.6, 0.4]]) s('circle', { cx: f2(fx + dx), cy: dy, r, fill: 'none', stroke: BLUE, 'stroke-width': 0.3 }, room.f);
    const shx = 0.6 * W, shy = 24;
    let x = shx + 1.4;
    for (const [bw, bh, c] of [[3, 9, '#9DB4F5'], [2.6, 7.6, '#FFA3CF'], [3.4, 10, '#FFE27A'], [2.8, 8.4, '#A6E6C0']]) { P.shape(room, 'rect', { x: f2(x), y: shy - bh, width: bw, height: bh, rx: 0.4 }, c); x += bw + 0.2; }
    P.shape(room, 'path', { d: `M${f2(shx + 19)} ${shy}h5l0.6-3.4h-6.2Z` }, '#FF9CC8');
    P.shape(room, 'rect', { x: f2(shx + 19.9), y: shy - 9.4, width: 3.2, height: 6.2, rx: 1.6 }, '#7AD49A', P.lw * 0.9);
    P.shape(room, 'rect', { x: f2(shx), y: shy, width: 26, height: 2, rx: 0.8 }, '#F5B47E');
  }
  P.shape(room, 'rect', { x: -2, y: FLOOR - 2.6, width: f2(W + 4), height: 2.6 }, '#FFFFFF');
  // the rug the chase runs over
  P.shape(room, 'ellipse', { cx: f2(0.46 * W), cy: 84.5, rx: f2(0.31 * W), ry: 8.6 }, '#BFE3EC');
  s('ellipse', { cx: f2(0.46 * W), cy: 84.5, rx: f2(0.31 * W - 2.6), ry: 6.4, fill: 'none', stroke: PINK, 'stroke-width': 0.9, 'stroke-dasharray': '2 1.6', opacity: 0.8 }, room.f);
  // the thread the yarn leaves on the floor (it comes in from the left)
  const floorThread = P.line(room, '', 0.6, YARN);
  const thY = x => GND - 0.3 + 0.55 * Math.sin(x * 0.45);
  const threadAlong = x1 => { let d = ''; for (let x = -2; x < x1; x += 2.5) d += `${d ? 'L' : 'M'}${f2(x)} ${f2(thY(x))}`; return `${d}L${f2(x1)} ${f2(thY(x1))}`; };
  // in front of the window (a layer of their own, so the frame's line stays behind them): a pot on the sill, the
  // curtains gathered and tied back at the waist, the rod
  const curtL = P.layer(root);
  P.shape(curtL, 'path', { d: `M${f2(wx + 9.5)} ${wy + wh + 2.4}l-1-4h6l-1 4Z` }, '#FF9CC8');
  P.shape(curtL, 'ellipse', { cx: f2(wx + 11.5), cy: wy + wh - 3.4, rx: 2.2, ry: 2.8 }, '#7AD49A', P.lw * 0.9);
  const curtains = [-1, 1].map(sd => {
    const sp = sprite(curtL), ex = sd < 0 ? wx : wx + ww;
    const d = sd < 0
      ? 'M-8-5H6Q2.6 10 3.6 22Q-1 26-2 30L-0.6 45H-9Z'
      : 'M8-5H-6Q-2.6 10-3.6 22Q1 26 2 30L0.6 45H9Z';
    P.shape(sp.L, 'path', { d }, '#FFC2DD');
    P.line(sp.L, sd < 0 ? 'M-3.4-4Q-4.4 10-3 23M-2.6 30.5L-4.2 44' : 'M3.4-4Q4.4 10 3 23M2.6 30.5L4.2 44', P.lw * 0.8);
    P.shape(sp.L, 'rect', { x: f2(sd * 4.4 - 5), y: 24.6, width: 10, height: 2.8, rx: 1.4, transform: `rotate(${sd * -6} ${f2(sd * 4.4)} 26)` }, YEL, P.lw * 0.9);
    return { sp, ex, sd };
  });
  P.line(curtL, `M${f2(wx - 11)} ${wy - 5}H${f2(wx + ww + 11)}`, 0.9);
  for (const x of [wx - 11, wx + ww + 11]) P.shape(curtL, 'circle', { cx: f2(x), cy: wy - 5, r: 1.3 }, YEL, 0.5);
  // the big plant in the corner, its leaves meeting the pot's rim (a layer above the curtains it reaches)
  const plantL = P.layer(root);
  const plant = sprite(plantL);
  const plx = Math.max(6, 0.05 * W);
  for (const [a, l] of [[-42, 17], [-18, 22], [6, 24], [28, 19], [52, 14]]) P.shape(plant.L, 'path', { d: `M0-8C-3.4-${f2(l * 0.5)}-2.6-${f2(l)} 0-${f2(l + 6)}C2.6-${f2(l)} 3.4-${f2(l * 0.5)} 0-8Z`, transform: `rotate(${a} 0 -8)` }, '#6CCB8C');
  P.shape(plantL, 'path', { d: `M${f2(plx - 5)} 66h10l-1.4 8h-7.2Z` }, '#FFB98A');
  // shadows on the floor
  s('ellipse', { cx: f2(bx + 3 * BK), cy: by + 0.8, rx: f2(22 * BK), ry: 2.8, fill: '#C9875A', opacity: 0.35 }, root);
  const catShadow = s('ellipse', { cy: GND + 0.6, rx: 10, ry: 1.8, fill: '#C9875A', opacity: 0.35 }, root);
  const yarnShadow = s('ellipse', { cy: GND + 0.5, rx: 3.6, ry: 1, fill: '#C9875A', opacity: 0.35 }, root);
  // a ball of yarn: wound round, its winding turning as it rolls, its shine staying put
  const yarnBall = L => {
    const b = sprite(L);
    P.shape(b.L, 'circle', { r: 4.2 }, YARN, LWC);
    const spin = sprite(b.L);
    for (const a of [-50, 10, 70]) s('path', { d: 'M-3.6 0A3.8 1.8 0 0 0 3.6 0', fill: 'none', stroke: BLUE, 'stroke-width': 0.4, transform: `rotate(${a})` }, spin.l);
    s('path', { d: 'M3.4-2.4q2.2-1.6 3.4 0.4', fill: 'none', stroke: YARN, 'stroke-width': 0.6, 'stroke-linecap': 'round' }, spin.f);
    s('circle', { cx: -1.4, cy: -1.7, r: 1, fill: '#FFFFFF', opacity: 0.6 }, b.f);
    return { b, spin };
  };
  // the box, behind (in the box's units): the back flap, its dark inside, the left flap; the peeking cat inside it
  const boxBack = s('g', {}, root);
  const bbL = P.layer(boxBack, true);
  P.shape(bbL, 'path', { d: `M${f2(bx - 10)} ${by - 28}L${f2(bx - 8)} ${by - 40}H${f2(bx + 19.5)}L${f2(bx + 22)} ${by - 28}Z` }, '#F2C592');
  P.shape(bbL, 'path', { d: `M${f2(bx - 16)} ${by - 24}L${f2(bx - 10)} ${by - 28}H${f2(bx + 22)}L${f2(bx + 16)} ${by - 24}Z` }, '#8A5A3C');
  P.shape(bbL, 'path', { d: `M${f2(bx - 16)} ${by - 24}L${f2(bx - 27)} ${by - 30}L${f2(bx - 21)} ${by - 34}L${f2(bx - 10)} ${by - 28}Z` }, '#F2C592');
  const pkL = P.layer(boxBack, true);
  const pTail = tailLines(P, pkL);
  const pHead = sprite(pkL);
  const pFace = catHead(P, pHead.L, 0, LWC);
  const pYarn = yarnBall(P.layer(boxBack, true));
  pYarn.spin.set('rotate(25)');
  // the running cat: tail and legs behind its body, the head turned toward the yarn
  const catRoot = s('g', {}, root);
  const cBack = P.layer(catRoot, true), cBody = P.layer(catRoot, true), cHead = P.layer(catRoot, true);
  const setTail = tailLines(P, cBack);
  const legs = [[-5.6, FUR_D], [8.4, FUR_D], [-7.2, FUR], [6.8, FUR]].map(([x, c]) => {
    const sp = sprite(cBack);
    P.shape(sp.L, 'path', { d: LEG }, c, LWC);
    s('ellipse', { cx: 0, cy: 5.6, rx: 1.75, ry: 1.25, fill: CREAM }, sp.f);
    return { sp, x };
  });
  P.shape(cBody, 'path', { d: CAT_BODY }, FUR, LWC);
  const belly = s('g', { 'clip-path': P.clip(cp => s('path', { d: CAT_BODY }, cp)) }, cBody.f);
  s('ellipse', { cx: 1.5, cy: -4.2, rx: 9, ry: 2.9, fill: CREAM }, belly);
  s('path', { d: 'M-6.4-15.8q0.9 2 0 3.8M-2.4-16.2q0.9 2.2 0 4.2M1.6-16.1q0.9 2 0 3.9', fill: 'none', stroke: STRIPE, 'stroke-width': 1.4, 'stroke-linecap': 'round' }, belly);
  s('path', { d: 'M-10.4-9.5Q-10-12.5-7.8-13.6', fill: 'none', stroke: '#FFFFFF', 'stroke-width': 1.1, 'stroke-linecap': 'round', opacity: 0.5 }, belly);
  const head = sprite(cHead);
  const face = catHead(P, head.L, 1.8, LWC);
  const yarn = yarnBall(P.layer(root, true));
  // the box, in front: its side, its front with the tape and a heart, the front flap; the paws on its edge
  const boxFront = s('g', {}, root);
  const bfL = P.layer(boxFront);
  P.shape(bfL, 'path', { d: `M${f2(bx + 16)} ${by - 24}L${f2(bx + 22)} ${by - 28}V${by - 4}L${f2(bx + 16)} ${by}Z` }, '#D49660');
  P.shape(bfL, 'rect', { x: f2(bx - 16), y: by - 24, width: 32, height: 24 }, '#E8B07A');
  s('rect', { x: f2(bx - 2.6), y: by - 24, width: 5.2, height: 24, fill: '#F6D3A2', opacity: 0.9 }, bfL.f);
  P.shape(bfL, 'path', { d: `M${f2(bx - 16)} ${by - 24}H${f2(bx + 16)}L${f2(bx + 14.5)} ${by - 19.5}H${f2(bx - 14.5)}Z` }, '#F2C592');
  P.shape(bfL, 'path', { d: heartD(1.25), transform: `translate(${f2(bx - 9)} ${by - 9})` }, PINK, 0.45);
  P.line(bfL, `M${f2(bx + 9)} ${by - 5}v-6m-1.8 1.8 1.8-1.8 1.8 1.8`, 0.45);
  const pawL = P.layer(boxFront, true);
  const paws = [-1, 1].map(() => {
    const sp = sprite(pawL);
    P.shape(sp.L, 'ellipse', { rx: 2.6, ry: 2 }, FUR, LWC);
    s('ellipse', { cx: 0, cy: 0.6, rx: 1.9, ry: 1.2, fill: CREAM }, sp.f);
    P.line(sp.L, 'M-0.7 0.6v1.1M0.7 0.6v1.1', 0.35);
    return sp;
  });
  const boxTr = wob => `rotate(${f2(wob)} ${f2(bx + 3 * BK)} ${by}) translate(${f2(bx)} ${by}) scale(${BK}) translate(${f2(-bx)} ${-by})`;
  // the thread over the box's edge, hearts, speed lines, the box's rustle (in the room's units)
  const fxL = P.layer(root, true);
  const boxThread = P.line(fxL, '', 0.6, YARN);
  const hearts = [0, 1, 2].map(() => { const sp = sprite(fxL); P.shape(sp.L, 'path', { d: heartD(1.5) }, PINK, 0.5); return sp; });
  const speed = [0, 1, 2].map(() => P.line(fxL, '', 0.6));
  const rustle = P.line(fxL, [[-20, -30, -3, -2], [-18, -36, -1.6, -3], [24, -31, 3, -2], [22, -37, 1.6, -3]].map(([dx, dy, ex, ey]) => { const [x, y] = B2(dx, dy); return `M${f2(x)} ${f2(y)}l${ex * BK} ${ey * BK}`; }).join(''), 0.6);
  // the player's own overlay: a pause mark and the seek bar (as before)
  const pauseMark = s('g', {}, root);
  s('circle', { cx: f2(W / 2), cy: 42, r: 11, fill: '#000000', opacity: 0.45 }, pauseMark);
  s('rect', { x: f2(W / 2 - 4.5), y: 36.5, width: 3, height: 11, rx: 1, fill: '#FFFFFF' }, pauseMark);
  s('rect', { x: f2(W / 2 + 1.5), y: 36.5, width: 3, height: 11, rx: 1, fill: '#FFFFFF' }, pauseMark);
  const bar = s('g', {}, root);
  s('rect', { x: f2(W * 0.06), y: 92, width: f2(W * 0.88), height: 1.6, rx: 0.8, fill: '#000000', opacity: 0.25 }, bar);
  const barFill = s('rect', { x: f2(W * 0.06), y: 92, width: 1, height: 1.6, rx: 0.8, fill: '#FF4FA8' }, bar);
  const knob = s('circle', { cy: 92.8, r: 2.4, fill: '#FFFFFF', stroke: '#FF4FA8', 'stroke-width': 0.8 }, bar);
  const VLEN = 6;
  const BLV = blinkTimes(4.3, 40, 23);
  // the chase in the room's units: the yarn rolls from YX0 to YR, then hops into the box; the cat runs to CX, creeps
  // to CL and leaps from there into the box; at v 1.0 (the pause) both are in the air, the cat's paws at the yarn
  const YX0 = 0.3 * W, YR = bx - 29, CX = 0.27 * W, CL = 0.3 * W, YIN = B2(2.4, -21.6);
  /** Video time at film time t: plays from T.video, stands at T.pause, jumps on T.seek, plays from T.play. */
  const vt = t => (t < T.video ? 0 : t < T.pause ? t - T.video : t < T.seek ? T.pause - T.video : t < T.play ? 3.0 : 3.0 + (t - T.play));
  return {
    vt,
    set(t) {
      P.step(t);
      const v = vt(t);
      // the room's small life, on the video's clock
      wCloud.setAttribute('transform', `translate(${f2(wx - 12 + mod(v * 2.2 + 8, ww + 24))} ${wy + 10})`);
      curtains.forEach(c => c.sp.set(`translate(${f2(c.ex)} ${wy}) skewX(${f2(1.6 * Math.sin(v * 1.3 + c.sd))})`));
      plant.set(`translate(${f2(plx)} 74) rotate(${f2(1.6 * Math.sin(v * 1.1))} 0 -8)`);
      // the box rocks once the cat is in it (out of sight, before the seek lands there)
      const wob = v > 3 ? 4 * Math.sin((v - 3) * 14) * Math.exp(-(v - 3) * 2) : 0;
      boxBack.setAttribute('transform', boxTr(wob)); boxFront.setAttribute('transform', boxTr(wob));
      show(rustle, v >= 3 && v < 3.42);
      if (v >= 3 && v < 3.42) rustle.setAttribute('opacity', f2(Math.floor(v * 20) % 2 ? 1 : 0.4));
      // the yarn rolls ahead, unravelling, then hops over the box's edge into it
      let yx = 0, yy = 0, ys = 1, yOn = true, hopping = false;
      if (v < 0.72) { const q = v / 0.72; yx = lerp(YX0, YR, q * (1.25 - 0.25 * q)); ys = 1 - 0.18 * q; yy = GND - 4.2 * ys; }
      else if (v < 1.25) { const q = (v - 0.72) / 0.53; hopping = true; ys = 0.82; yx = lerp(YR, YIN[0], q); yy = lerp(GND - 4.2 * ys, YIN[1], q) - 26 * arc4(q); }
      else yOn = false;
      yarn.b.set(`translate(${f2(yx)} ${f2(yy)}) scale(${f2(ys * CK * 0.85)})`, yOn);
      if (yOn) yarn.spin.set(`rotate(${f2(((yx - YX0) / 3.6) * 57.3 + (hopping ? (v - 0.72) * 700 : 0))})`);
      show(yarnShadow, yOn);
      if (yOn) { const h = GND - 4.2 * ys - yy; yarnShadow.setAttribute('cx', f2(yx)); yarnShadow.setAttribute('rx', f2(3.6 * (1 - clamp(h / 50) * 0.6))); yarnShadow.setAttribute('opacity', f2(0.35 * (1 - clamp(h / 40)))); }
      // the thread: along the floor behind the yarn; up to it in the air; later over the box's edge into it
      if (!hopping && yOn) { floorThread.setAttribute('d', threadAlong(yx)); boxThread.setAttribute('d', ''); }
      else if (hopping) {
        floorThread.setAttribute('d', `${threadAlong(YR)}Q${f2(lerp(YR, yx, 0.5))} ${f2(GND)} ${f2(yx)} ${f2(yy + 3)}`);
        boxThread.setAttribute('d', '');
      } else {
        const [x0] = B2(-17, 0), [x1, y1] = B2(-15.6, -24.3), [x2, y2] = B2(-8, -24.4);
        floorThread.setAttribute('d', threadAlong(x0));
        boxThread.setAttribute('d', `M${f2(x0)} ${f2(thY(x0))}Q${f2(x0 - 0.6)} ${f2(lerp(GND, y1, 0.55))} ${f2(x1)} ${f2(y1)}Q${f2(lerp(x1, x2, 0.5))} ${f2(y1 - 1.6)} ${f2(x2)} ${f2(y2)}`);
      }
      // the cat: the chase, the crouch with its wiggle, the pounce (frozen mid-air on the pause), into the box
      let cat = null;
      if (v < 0.5) cat = { x: lerp(-0.3 * W, CX, v / 0.5), y: GND, pose: 'run' };
      else if (v < 0.72) cat = { x: lerp(CX, CL, E.out2((v - 0.5) / 0.22)), y: GND, pose: 'crouch' };
      else if (v < 1.32) { const q = (v - 0.72) / 0.6; cat = { x: lerp(CL, bx - 2, q), y: lerp(GND, 58, q) - 35 * arc4(q), pose: 'leap', q }; }
      show(catRoot, !!cat);
      show(catShadow, !!cat);
      speed.forEach(el => show(el, false));
      if (cat) {
        let r = 0, sx = 1, sy = 1, bodyY = 0, legA = [0, 0, 0, 0], legS = 1, headR = 0, headX = 12.4, headY = -17.2, eyes = 'round', mouth = 'w', tail;
        if (cat.pose === 'run') {
          const ph = v * TAU * 3.4, sn = Math.sin(ph);
          bodyY = -1.6 * Math.max(0, Math.sin(ph + 0.6)); r = -5 * Math.sin(ph + 0.3); headR = 4 * sn;
          legA = [40 * sn, -40 * Math.sin(ph + 0.4), 40 * Math.sin(ph + 0.3), -40 * Math.sin(ph + 0.7)];
          tail = `M-11-10.5C-17-${f2(11 - 2 * sn)}-21-${f2(15 + 2 * sn)}-19-${f2(21 + 2 * sn)}`;
          speed.forEach((el, i) => { show(el, true); const yy2 = cat.y - (6 + i * 3.6) * CK, xx = cat.x - (15 + i * 2.4) * CK; el.setAttribute('d', `M${f2(xx)} ${f2(yy2)}h${f2(-(4 + ((i + Math.floor(v * 24)) % 3) * 1.6) * CK)}`); });
        } else if (cat.pose === 'crouch') {
          const q = (v - 0.5) / 0.22, k = E.out2(clamp(q / 0.3));
          bodyY = 2.2 * k * CK; legS = 1 - 0.3 * k; r = (8 + 3 * Math.sin(v * 55)) * k; headR = -10 * k;
          eyes = 'big';
          const lash = Math.sin(v * 30);
          tail = `M-11-10.5C-16-${f2(12 + 2 * lash)}-17-${f2(18 + 3 * lash)}-${f2(13 + 4 * lash)}-${f2(22 + lash)}`;
        } else {
          // stretched flat out, head forward and low, paws reaching for the yarn
          const q = cat.q;
          r = lerp(-26, 40, E.io2(q)); sx = 1.1; sy = 0.92; headX = 15; headY = -13.5; headR = 10;
          legA = [62, -72, 58, -78];
          eyes = q < 0.55 ? 'big' : 'happy'; mouth = 'open';
          tail = 'M-11-10.5C-18-9-24-8-29-6.5';
        }
        catRoot.setAttribute('transform', `translate(${f2(cat.x)} ${f2(cat.y + bodyY)}) rotate(${f2(r)} 0 ${f2(-9 * CK)}) scale(${f2(sx * CK)} ${f2(sy * CK)})`);
        legs.forEach((lg, i) => lg.sp.set(`translate(${f2(lg.x)} -6.4) rotate(${f2(legA[i])}) scale(1 ${f2(legS)})`));
        setTail(tail);
        head.set(`translate(${headX} ${headY}) rotate(${f2(headR)})`);
        face.set(eyes, mouth);
        const h = GND - cat.y;
        catShadow.setAttribute('cx', f2(cat.x)); catShadow.setAttribute('rx', f2(10 * CK * (1 - clamp(h / 60) * 0.6))); catShadow.setAttribute('opacity', f2(0.35 * (1 - clamp(h / 45))));
      }
      // the peek: out of the box with the yarn on its head, paws on the edge, the tail up; from v 5.5 it ducks and pops
      const loop = v >= 5.5 ? mod(v - 5.5, 5) : -1;
      const duck = loop < 3.4 ? 0 : loop < 3.7 ? E.in2((loop - 3.4) / 0.3) : loop < 4.1 ? 1 : 1 - E.out3(clamp((loop - 4.1) / 0.3));
      const pk = clamp((v - 3.4) / 0.32), peek = v >= 3.4;
      const hy = lerp(68, 49.5, E.outBack(pk)) + 19 * duck, tilt = peek ? 6 * Math.sin(v * 1.6) : 0;
      pHead.set(`translate(${f2(bx + 3)} ${f2(hy)}) rotate(${f2(tilt)})`, peek);
      const happy = v < 4.3 || (loop >= 4.1 && loop < 4.9);
      pFace.set(happy ? 'happy' : 'round', 'w', happy ? 0 : blinkAt(v, BLV));
      paws.forEach((sp, i) => {
        const k = peek ? spring(v - 3.48 - i * 0.05, 0.4, 3.4) * (1 - duck) : 0;
        sp.set(`translate(${f2(bx - 3.5 + i * 13)} ${by - 23.6}) scale(${f2(Math.max(0.01, k))})`, k > 0.02);
      });
      const yk = v >= 3.5 ? spring(v - 3.5, 0.35, 3) : 0;
      pYarn.b.set(`translate(${f2(bx + 4.4)} ${f2(hy - 9.6 - 14 * (1 - yk))}) rotate(${f2(tilt + 14)}) scale(0.78)`, v >= 3.5);
      const tr = clamp((v - 3.6) / 0.3), sw = 2.2 * Math.sin((v - 3.6) * 2.6);
      if (v >= 3.6) pTail(`M${f2(bx + 15)} ${by - 22}C${f2(bx + 19)} ${f2(by - 22 - 6 * tr)} ${f2(bx + 21 + sw * 0.5)} ${f2(by - 22 - 12 * tr)} ${f2(bx + 18 + sw * 2 * tr)} ${f2(by - 22 - 17 * tr)}`);
      else pTail('');
      hearts.forEach((sp, j) => {
        if (v < 3.9 + j * 0.55) { sp.set('', false); return; }
        const kk = Math.floor((v - 3.9 - j * 0.55) / 1.65), age = v - 3.9 - j * 0.55 - kk * 1.65;
        const on = age < 1.4, sc = Math.min(1, age * 5) * (1 - clamp((age - 1.1) / 0.3));
        const [x, y] = B2(11 + 3 * Math.sin(age * 5 + kk), hy - by - 11 - 14 * age);
        sp.set(`translate(${f2(x)} ${f2(y)}) scale(${f2(Math.max(0.01, sc * BK))})`, on && sc > 0.02);
      });
      // the pause mark and the seek bar, exactly as the room drives them
      show(pauseMark, t >= T.pause && t < T.play);
      const prog = clamp(v / VLEN);
      barFill.setAttribute('width', f2(Math.max(0.2, W * 0.88 * prog)));
      knob.setAttribute('cx', f2(W * 0.06 + W * 0.88 * prog));
      show(bar, t >= T.pause - 0.25 && t < T.play + 0.6);
    },
  };
}

// ---------------------------------------------------------------- 阿团's desktop
/**
 * 阿团's desktop, of no real system's look: a wallpaper of our own (an evening sky, a big low sun with a halo and slow
 * rays, outlined clouds drifting, lilac and mint hills with round trees, a meadow with flowers), three icons down the
 * left (a folder, a picture, the game) with blank label bars, a floating pill of round app buttons on the film's pink
 * plate. Drawn whole when made (the style films call it once); set(t) drifts the clouds and turns the rays.
 */
export function desktopPic(svg, w, hh) {
  const u = hh / 100, W = w / u;
  const P = printer(svg, 0.55);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  const gid = P.uid(), gr = s('linearGradient', { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 }, P.defs);
  for (const [o, c] of [[0, '#FFD3E6'], [0.5, '#FFE5D6'], [1, '#FFF0DC']]) s('stop', { offset: o, 'stop-color': c }, gr);
  s('rect', { x: -1, y: -1, width: f2(W + 2), height: 102, fill: `url(#${gid})` }, root);
  const sx = 0.8 * W, sy = 40;
  s('circle', { cx: f2(sx), cy: sy, r: 22, fill: '#FFF3C8', opacity: 0.65 }, root);
  const rays = s('g', {}, root);
  for (let i = 0; i < 12; i++) s('path', { d: 'M0-15.5V-19', stroke: '#FFC93C', 'stroke-width': 1.4, 'stroke-linecap': 'round', transform: `rotate(${i * 30})` }, rays);
  s('circle', { cx: f2(sx + 0.9), cy: sy + 0.7, r: 12.5, fill: PINK, opacity: 0.45 }, root);
  s('circle', { cx: f2(sx), cy: sy, r: 12.5, fill: YEL }, root);
  const sky = P.layer(root);
  const clouds = [[0.12, 18, 1.2], [0.46, 10, 0.9], [0.62, 27, 1.05]].map(([x, y, k]) => { const sp = sprite(sky); P.shape(sp.L, 'path', { d: cloudD(0, 0, k) }, '#FFFFFF'); return { sp, x: x * W, y }; });
  const land = P.layer(root);
  P.shape(land, 'path', { d: `M-2 66C${f2(0.12 * W)} 52 ${f2(0.3 * W)} 54 ${f2(0.45 * W)} 62S${f2(0.78 * W)} 50 ${f2(W + 2)} 60V102H-2Z` }, '#DCC9FF');
  for (const [x, k] of [[0.3, 1], [0.36, 0.8], [0.64, 0.9], [0.7, 0.7]]) {
    P.shape(land, 'rect', { x: f2(x * W - 0.8 * k), y: f2(72 - 8 * k), width: f2(1.6 * k), height: f2(9 * k) }, '#E0A574');
    P.shape(land, 'circle', { cx: f2(x * W), cy: f2(72 - 10 * k), r: f2(4.4 * k) }, '#7DD69A');
  }
  P.shape(land, 'path', { d: `M-2 76C${f2(0.2 * W)} 66 ${f2(0.38 * W)} 68 ${f2(0.55 * W)} 74S${f2(0.85 * W)} 66 ${f2(W + 2)} 72V102H-2Z` }, '#BFEBCF');
  P.shape(land, 'path', { d: `M-2 86C${f2(0.25 * W)} 80 ${f2(0.6 * W)} 84 ${f2(W + 2)} 80V102H-2Z` }, '#A4DE8E');
  for (let i = 0; i < 9; i++) s('circle', { cx: f2(((i * 37) % 97) / 97 * W), cy: f2(88 + ((i * 5) % 7)), r: 0.9, fill: [PINK, '#FFFFFF', YEL][i % 3] }, land.f);
  // three icons down the left: a folder, a picture, the game; blank label bars under them
  const ic = P.layer(root);
  const iy = i => 10 + i * 19;
  P.shape(ic, 'path', { d: `M3 ${iy(0) - 4.5}h4.2l1.4 1.6h6.4v8.6H3Z` }, '#FFD75E');
  P.shape(ic, 'path', { d: `M3 ${iy(0) - 1}h12v5.7H3Z` }, '#FFE79A');
  P.shape(ic, 'rect', { x: 3, y: iy(1) - 5, width: 12, height: 10, rx: 1.4 }, '#FFFFFF');
  s('path', { d: `M4.4 ${iy(1) + 3.6}l3.4-4.4 2.6 3 1.6-1.8 2.6 3.2Z`, fill: '#7DD69A' }, ic.f);
  s('circle', { cx: 12, cy: iy(1) - 2.2, r: 1.3, fill: PINK }, ic.f);
  P.shape(ic, 'rect', { x: 3, y: iy(2) - 5.5, width: 12, height: 11, rx: 3 }, '#D9EEFF');
  P.shape(ic, 'path', { d: `M5.5 ${iy(2) + 3.2}C5.2 ${iy(2) - 1} 7 ${iy(2) - 3} 9 ${iy(2) - 3}C11 ${iy(2) - 3} 12.8 ${iy(2) - 1} 12.5 ${iy(2) + 3.2}C12.3 ${iy(2) + 4.2} 5.7 ${iy(2) + 4.2} 5.5 ${iy(2) + 3.2}Z` }, '#4FCB7E', 0.45);
  for (const dx of [-1.3, 1.3]) { s('ellipse', { cx: 9 + dx, cy: iy(2) - 0.2, rx: 0.95, ry: 1.15, fill: '#FFFFFF' }, ic.f); s('circle', { cx: 9 + dx + 0.2, cy: iy(2), r: 0.5, fill: BLUE }, ic.f); }
  for (let i = 0; i < 3; i++) s('rect', { x: 3.2, y: iy(i) + 7, width: 11.6, height: 1.9, rx: 0.95, fill: '#FFFFFF', opacity: 0.85 }, root);
  // the floating bar of round app buttons
  const barL = P.layer(root, true);
  const bw = 0.5 * W, bx0 = (W - bw) / 2;
  s('rect', { x: f2(bx0 + 1), y: 86.2, width: f2(bw), height: 10.5, rx: 5.25, fill: MIS }, barL.f);
  P.shape(barL, 'rect', { x: f2(bx0), y: 85.2, width: f2(bw), height: 10.5, rx: 5.25 }, '#FFFFFF');
  ['#5E92F2', PINK, YEL, '#4FCB7E', '#B57CEB'].forEach((c, i) => {
    const x = bx0 + (bw * (i + 0.5)) / 5;
    P.shape(barL, 'circle', { cx: f2(x), cy: 90.45, r: 3.3 }, c, 0.45);
    const g = [`M${f2(x - 1.2)} 89.2h2.4v2.4h-2.4Z`, `M${f2(x - 0.9)} 89l2.2 1.45-2.2 1.45Z`, sparkD(1.5), heartD(0.6), `M${f2(x - 1.3)} 90.45h2.6`][i];
    s('path', { d: g, fill: i === 4 ? 'none' : '#FFFFFF', stroke: i === 4 ? '#FFFFFF' : 'none', 'stroke-width': 0.8, 'stroke-linecap': 'round', transform: i === 2 || i === 3 ? `translate(${f2(x)} 90.45)` : undefined }, barL.f);
  });
  s('circle', { cx: f2(bx0 + bw / 10), cy: 94.4, r: 0.5, fill: BLUE }, barL.f);
  const api = {
    set(t) {
      P.step(t);
      clouds.forEach((c, i) => c.sp.set(`translate(${f2(mod(c.x + t * (1.6 + i * 0.5) + 20, W + 40) - 20)} ${f2(c.y)})`));
      rays.setAttribute('transform', `translate(${f2(sx)} ${sy}) rotate(${f2(t * 8)})`);
    },
  };
  api.set(0);
  return api;
}
