// S-kit · motion kit shared by the style samples S-a, S-b, S-c. Every function is a pure function of film time:
// nothing survives from one render to the next, so any frame can be computed alone and in any order.
import { clamp, lerp, prog, E, rng, noise, TAU } from '../../engine/core.js';

export const FPS = 60;
/** 120 BPM: a beat is 0.5 s, a bar 2 s. at(bar, beat) in seconds, both 1-indexed. */
export const at = (bar, beat = 1) => (bar - 1) * 2 + (beat - 1) * 0.5;

/** Eases named by role (STANDARD §3): arrivals long-tailed, camera both ways, exits accelerate. */
export const ease = { arrive: E.outExpo, land: E.out4, camera: E.io2, leave: E.in3, snap: E.out3, lin: E.lin };

/** Closed-form step response of a damped spring, 0 → 1, `t` s after release (zeta: damping ratio, hz: frequency). */
export function spring(t, zeta = 0.5, hz = 2.5) {
  if (t <= 0) return 0;
  const w = TAU * hz;
  if (zeta >= 1) return 1 - Math.exp(-w * t) * (1 + w * t);
  const wd = w * Math.sqrt(1 - zeta * zeta);
  return 1 - Math.exp(-zeta * w * t) * (Math.cos(wd * t) + ((zeta * w) / wd) * Math.sin(wd * t));
}
/** A spring from a to b released at t0. */
export const sp = (t, t0, a, b, zeta = 0.5, hz = 2.5) => a + (b - a) * spring(t - t0, zeta, hz);

/** Impulse response kicked at t0 whose first peak is `amp`: recoil, wobble after a landing, a bumped neighbour. */
export function ring(t, t0, amp, zeta = 0.3, hz = 3) {
  const x = t - t0;
  if (x <= 0) return 0;
  const w = TAU * hz, wd = w * Math.sqrt(1 - zeta * zeta);
  const tp = Math.atan(wd / (zeta * w)) / wd;
  const peak = Math.exp(-zeta * w * tp) * Math.sin(wd * tp);
  return (amp * Math.exp(-zeta * w * x) * Math.sin(wd * x)) / peak;
}

/** Anticipation → action → overshoot → settle as one progress value (dips below 0, passes 1, settles on 1). */
export function antic(t, t0, { ant = 0.1, back = 0.12, zeta = 0.5, hz = 2.6 } = {}) {
  if (t <= t0) return 0;
  if (t < t0 + ant) return -back * E.out2((t - t0) / ant);
  return sp(t, t0 + ant, -back, 1, zeta, hz);
}

/** Pop-in scale for something that appears at t0 (0 before, springs through 1). */
export const pop = (t, t0, zeta = 0.42, hz = 3.4) => (t < t0 ? 0 : spring(t - t0, zeta, hz));
/** Quick exit: 1 → 0 between t1 and t1 + d on in3. */
export const out = (t, t1, d = 0.16) => 1 - E.in3(prog(t1, t1 + d, t));
/** Present between t0 and t1: pops in, leaves fast. */
export const life = (t, t0, t1, zeta, hz, d) => (t < t0 || t >= t1 + (d ?? 0.16) ? 0 : pop(t, t0, zeta, hz) * out(t, t1, d));

/** Volume-keeping squash: sy is the vertical scale, sx compensates. */
export const vol = sy => ({ sx: Math.pow(sy, -0.65), sy });
/** Squash on contact at tHit, rebound through a stretch and settle: the sy of a landing body. */
export const landSq = (t, tHit, depth = 0.24, zeta = 0.32, hz = 3.6) => 1 - ring(t, tHit, depth, zeta, hz);

/** n start times from t0, the first gap `gap`, each next gap ×k (shrinking stagger). */
export function stag(t0, n, gap, k = 0.84) {
  const outs = [];
  let x = t0, g = gap;
  for (let i = 0; i < n; i++) { outs.push(x); x += g; g *= k; }
  return outs;
}

/** Hit-stop: freeze local time for d seconds at th. */
export const hold = (t, th, d) => (t < th ? t : t < th + d ? th : t - d);

/** Piecewise motion through keys [[t, x, y, ease?]]; returns [x, y]. */
export function path(t, keys) {
  if (t <= keys[0][0]) return [keys[0][1], keys[0][2]];
  const n = keys.length;
  if (t >= keys[n - 1][0]) return [keys[n - 1][1], keys[n - 1][2]];
  let i = 1;
  while (keys[i][0] <= t) i++;
  const a = keys[i - 1], b = keys[i], e = b[3] || E.io2;
  const q = e((t - a[0]) / (b[0] - a[0]));
  return [lerp(a[1], b[1], q), lerp(a[2], b[2], q)];
}
/** A parabolic hop from p0 to p1 between t0 and t1, `lift` px above the higher end. Returns [x, y, vy]. */
export function hop(t, t0, t1, p0, p1, lift) {
  const u = clamp((t - t0) / (t1 - t0));
  const top = Math.min(p0[1], p1[1]) - lift;
  const c = 2 * top - (p0[1] + p1[1]) / 2;
  const y = (1 - u) * (1 - u) * p0[1] + 2 * u * (1 - u) * c + u * u * p1[1];
  const vy = (2 * (1 - u) * (c - p0[1]) + 2 * u * (p1[1] - c)) / (t1 - t0);
  return [lerp(p0[0], p1[0], u), y, vy];
}

/** Decaying camera shake kicked at t0. */
export function shake(t, t0, dur, amp = 18, hz = 24, seed = 1) {
  if (t < t0 || t > t0 + dur) return { x: 0, y: 0, r: 0 };
  const k = 1 - (t - t0) / dur, a = amp * k * k;
  return { x: noise(t * hz, seed) * a, y: noise(t * hz, seed + 3) * a, r: noise(t * hz * 0.7, seed + 7) * a * 0.03 };
}
export const shakes = (t, list) => list.reduce((acc, [t0, dur, amp, seed]) => {
  const q = shake(t, t0, dur, amp, 24, seed);
  return { x: acc.x + q.x, y: acc.y + q.y, r: acc.r + q.r };
}, { x: 0, y: 0, r: 0 });

/** A seeded spray of n particles from (x, y) with drag and gravity, closed form. at(i, tau) → {x, y, r, s, o}. */
export function spray(seed, n, { x = 0, y = 0, dir = -90, cone = 140, speed = [500, 1300], g = 2200, drag = 1.6, spin = [-720, 720], size = [0.7, 1.2], life: lf = 1.2 } = {}) {
  const r = rng(seed);
  const parts = Array.from({ length: n }, () => {
    const a = ((dir + (r() - 0.5) * cone) * Math.PI) / 180, v = lerp(speed[0], speed[1], r());
    return { vx: Math.cos(a) * v, vy: Math.sin(a) * v, w: lerp(spin[0], spin[1], r()), s: lerp(size[0], size[1], r()), r0: r() * 360, life: lf * lerp(0.7, 1.1, r()), k: r() };
  });
  return {
    n, parts,
    at(i, tau) {
      const p = parts[i];
      if (tau < 0) return null;
      const ek = Math.exp(-drag * tau), q = (1 - ek) / drag;
      return { x: x + p.vx * q, y: y + p.vy * q + (g / drag) * (tau - q), r: p.r0 + p.w * tau, s: p.s, o: 1 - clamp((tau - p.life * 0.75) / (p.life * 0.25)), k: p.k };
    },
  };
}

/** Asymmetric click: the cursor presses to 0.84 in 0.1 s and releases in 0.22 s. Returns its scale. */
export function clickScale(t, tc) {
  if (t < tc) return 1;
  if (t < tc + 0.1) return lerp(1, 0.84, E.in2((t - tc) / 0.1));
  return lerp(0.84, 1, E.out2(clamp((t - tc - 0.1) / 0.22)));
}
/** The pressed depth (0..1) of a button clicked at tc: down in 0.08 s, springs back. */
export function pressK(t, tc) {
  if (t < tc - 0.06) return 0;
  if (t < tc + 0.04) return E.out2(clamp((t - tc + 0.06) / 0.1));
  return Math.max(0, 1 - spring(t - tc - 0.04, 0.4, 4.5));
}

/** 0 → 1 → 0 window with eased edges. */
export const win = (t, t0, t1, up = 0.1, down = 0.1) =>
  t < t0 || t > t1 ? 0 : Math.min(E.out3(prog(t0, t0 + up, t)), 1 - E.in3(prog(t1 - down, t1, t)));
/** Keyed discrete state: the last [t, value] whose t ≤ now. */
export function stateAt(t, keys) {
  let v = keys[0][1];
  for (const [k, q] of keys) if (t >= k) v = q;
  return v;
}
/** A blink (0..1) at each time in `times`, 0.16 s long. */
export const blinkAt = (t, times) => times.reduce((m, b) => Math.max(m, win(t, b, b + 0.16, 0.06, 0.08)), 0);

export { clamp, lerp, prog, E, rng, noise, TAU };
