// Piik film engine — core.
// Every frame is a pure function of time t (seconds): no CSS transitions, no wall-clock animation.
// That makes frames reproducible, renderable out of order (parallel workers) and frame-locked to the audio.

// ---------------------------------------------------------------- math
export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, t) => a + (b - a) * t;
/** Normalised progress of x through [a, b], clamped to 0..1. */
export const prog = (a, b, x) => (b === a ? (x >= b ? 1 : 0) : clamp((x - a) / (b - a)));
export const TAU = Math.PI * 2;
export const rad = d => (d * Math.PI) / 180;

// ---------------------------------------------------------------- easing
const c1 = 1.70158, c3 = c1 + 1;
export const E = {
  lin: x => x,
  in2: x => x * x, out2: x => 1 - (1 - x) ** 2, io2: x => (x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2),
  in3: x => x ** 3, out3: x => 1 - (1 - x) ** 3, io3: x => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2),
  in4: x => x ** 4, out4: x => 1 - (1 - x) ** 4, io4: x => (x < 0.5 ? 8 * x ** 4 : 1 - (-2 * x + 2) ** 4 / 2),
  inExpo: x => (x === 0 ? 0 : 2 ** (10 * x - 10)),
  outExpo: x => (x === 1 ? 1 : 1 - 2 ** (-10 * x)),
  outBack: x => 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2,
};
const easeOf = e => (typeof e === 'function' ? e : E[e] || E.lin);

/**
 * Keyframe interpolation. keys = [[t, value, ease?], ...] sorted by t.
 * The ease on a key shapes the segment that ENDS at that key. Values may be numbers or number arrays.
 */
export function kf(t, keys) {
  const n = keys.length;
  if (t <= keys[0][0]) return keys[0][1];
  if (t >= keys[n - 1][0]) return keys[n - 1][1];
  let i = 1;
  while (keys[i][0] <= t) i++;
  const [t0, v0] = keys[i - 1];
  const [t1, v1, e] = keys[i];
  const q = easeOf(e)((t - t0) / (t1 - t0));
  return Array.isArray(v0) ? v0.map((a, j) => a + (v1[j] - a) * q) : v0 + (v1 - v0) * q;
}
/** Single tween from a (at t0) to b (at t1). */
export const tw = (t, t0, t1, a, b, e = 'lin') => a + (b - a) * easeOf(e)(prog(t0, t1, t));
/** 0→1 pulse: rises over [t0, t0+up], holds, falls over [t1-down, t1]. */
export const pulse = (t, t0, t1, up = 0.1, down = 0.1, eIn = 'out3', eOut = 'in3') =>
  t < t0 || t > t1 ? 0 : Math.min(easeOf(eIn)(prog(t0, t0 + up, t)), 1 - easeOf(eOut)(prog(t1 - down, t1, t)));

// ---------------------------------------------------------------- music clock
/** Beat clock: at(bar, beat) → seconds (1-indexed, beat may be fractional). */
export function clock(bpm, beatsPerBar = 4, offset = 0) {
  const spb = 60 / bpm;
  return {
    bpm, spb, bar: spb * beatsPerBar,
    at: (bar, beat = 1) => offset + ((bar - 1) * beatsPerBar + (beat - 1)) * spb,
    beat: t => (t - offset) / spb, // continuous beat index from 0
  };
}

// ---------------------------------------------------------------- noise / random
export function hash(i) {
  let h = Math.imul((i | 0) ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}
/** Smooth 1D value noise in [-1, 1]. */
export function noise(x, seed = 0) {
  const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f);
  const a = hash(i + seed * 7919) * 2 - 1, b = hash(i + 1 + seed * 7919) * 2 - 1;
  return a + (b - a) * u;
}
/** Seeded PRNG (mulberry32) → function returning [0,1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = (r, arr) => arr[Math.floor(r() * arr.length) % arr.length];
export const range = (r, a, b) => a + (b - a) * r();

/** Deterministic camera shake: returns {x, y, r} decaying from t0 over dur. */
export function shake(t, t0, dur, amp = 20, freq = 30, seed = 1) {
  if (t < t0 || t > t0 + dur) return { x: 0, y: 0, r: 0 };
  const k = 1 - (t - t0) / dur, a = amp * k * k;
  return { x: noise(t * freq, seed) * a, y: noise(t * freq, seed + 3) * a, r: noise(t * freq * 0.7, seed + 7) * a * 0.04 };
}

// ---------------------------------------------------------------- DOM
const SVGNS = 'http://www.w3.org/2000/svg';
function applyAttrs(el, attrs, isSvg) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null) continue;
    if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class' && !isSvg) el.className = v;
    else el.setAttribute(k, v);
  }
}
/** Create an HTML element. */
export function h(tag, attrs, parent) {
  const el = document.createElement(tag);
  applyAttrs(el, attrs, false);
  if (parent) parent.appendChild(el);
  return el;
}
/**
 * An SVG element's setAttribute. A frame states all of its attributes and most of them stand from one frame to the
 * next, yet the browser lays out and paints again whatever is written: only a new value is. What is wholly transparent
 * is not laid out at all.
 */
function write(attr, value) {
  const next = String(value), name = attr === 'opacity' ? this.fade : attr;
  if (this.kept[name] === next) return;
  this.kept[name] = next;
  const { setAttribute, removeAttribute } = SVGElement.prototype;
  setAttribute.call(this, name, next);
  if (attr === 'opacity') { if (Number(next)) removeAttribute.call(this, 'display'); else setAttribute.call(this, 'display', 'none'); }
}
function drop(name) {
  if (this.kept[name] === undefined) return;
  delete this.kept[name];
  SVGElement.prototype.removeAttribute.call(this, name);
}
const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse']);
/**
 * What an element's opacity is written as. A shape with one paint fades by that paint's own: an opacity over it would
 * have the browser keep a layer for the shape.
 */
function fadeOf(tag, a, parent) {
  if (!SHAPES.has(tag) || !a || a['fill-opacity'] !== undefined) return 'opacity';
  if (a.fill === 'none') return a.stroke ? 'stroke-opacity' : 'opacity';
  return a.fill && !a.stroke && !parent?.closest('[stroke]') ? 'fill-opacity' : 'opacity';
}
/** Create an SVG element (use tag 'svg' for a root). */
export function s(tag, attrs, parent) {
  const el = document.createElementNS(SVGNS, tag);
  el.kept = {}; el.fade = fadeOf(tag, attrs, parent); el.setAttribute = write; el.removeAttribute = drop;
  applyAttrs(el, attrs, true);
  if (parent) parent.appendChild(el);
  return el;
}

/**
 * Set CSS transform/opacity on an HTML element. p: {x,y,s,sx,sy,r,skx,sky,o,ox,oy}.
 * Order: translate → rotate → skew → scale (about transform-origin).
 */
export function T(el, p) {
  let tr = '';
  if (p.x || p.y) tr += `translate(${(p.x || 0).toFixed(2)}px,${(p.y || 0).toFixed(2)}px)`;
  if (p.r) tr += ` rotate(${p.r.toFixed(3)}deg)`;
  if (p.skx || p.sky) tr += ` skew(${(p.skx || 0).toFixed(3)}deg,${(p.sky || 0).toFixed(3)}deg)`;
  const sc = p.s ?? 1, sx = sc * (p.sx ?? 1), sy = sc * (p.sy ?? 1);
  if (sx !== 1 || sy !== 1) tr += ` scale(${sx.toFixed(4)},${sy.toFixed(4)})`;
  el.style.transform = tr || 'none';
  if (p.o !== undefined) el.style.opacity = clamp(p.o).toFixed(3);
  if (p.ox !== undefined || p.oy !== undefined) el.style.transformOrigin = `${p.ox ?? '50%'} ${p.oy ?? '50%'}`;
  return el;
}
/** Set an SVG transform attribute. p: {x,y,s,sx,sy,r,skx,cx,cy} (rotation/scale about cx,cy). */
export function ST(el, p) {
  const cx = p.cx || 0, cy = p.cy || 0;
  const sc = p.s ?? 1, sx = sc * (p.sx ?? 1), sy = sc * (p.sy ?? 1);
  let tr = `translate(${(p.x || 0) + cx} ${(p.y || 0) + cy})`;
  if (p.r) tr += ` rotate(${p.r})`;
  if (p.skx) tr += ` skewX(${p.skx})`;
  if (sx !== 1 || sy !== 1) tr += ` scale(${sx} ${sy})`;
  if (cx || cy) tr += ` translate(${-cx} ${-cy})`;
  el.setAttribute('transform', tr);
  if (p.o !== undefined) el.setAttribute('opacity', clamp(p.o).toFixed(3));
  return el;
}
/** Show/hide without losing a custom inline display (e.g. flex): the value is remembered while hidden. */
export const show = (el, on) => {
  if (on) { if (el.style.display === 'none') el.style.display = el.__disp ?? ''; }
  else if (el.style.display !== 'none') { el.__disp = el.style.display; el.style.display = 'none'; }
};
export const O = (el, o) => { el.style.opacity = clamp(o).toFixed(3); show(el, o > 0.001); };

// ---------------------------------------------------------------- film / scenes
export class Film {
  /**
   * @param {object} o {width, height, duration, background}
   */
  constructor(o) {
    this.W = o.width; this.H = o.height;
    this.duration = o.duration;
    this.lang = o.lang;
    this.stage = o.stage;
    this.stage.style.width = this.W + 'px';
    this.stage.style.height = this.H + 'px';
    if (o.background) this.stage.style.background = o.background;
    this.scenes = [];
    this.layers = [];
  }
  /**
   * Add a scene visible during [t0, t1). build(root) returns update(localTime, globalTime). During `covers` ([from,
   * to)) its paper hides the whole frame: nothing under it is drawn.
   */
  scene(name, t0, t1, build, z = 0, covers = null) {
    const root = h('div', { class: 'scene', 'data-scene': name, 'data-off': '' }, this.stage);
    root.style.zIndex = z;
    const update = build(root, { t0, t1, dur: t1 - t0 }) || (() => {});
    this.scenes.push({ name, t0, t1, z, covers, root, update, on: false });
    return root;
  }
  /** Always-on layer (grain, flashes, letterbox). build(root) returns update(t). */
  layer(name, build, z = 100) {
    const root = h('div', { class: 'scene layer', 'data-layer': name }, this.stage);
    root.style.zIndex = z;
    const update = build(root) || (() => {});
    this.layers.push({ name, z, root, update, on: true });
    return root;
  }
  /** Render time t. */
  render(t) {
    const over = this.scenes.find(sc => sc.covers && t >= sc.covers[0] && t < sc.covers[1])?.z ?? -1;
    const draw = (part, on, ...at) => {
      if (on !== part.on) { part.root.toggleAttribute('data-off', !on); part.on = on; }
      if (on) part.update(...at);
    };
    for (const sc of this.scenes) draw(sc, t >= sc.t0 && t < sc.t1 && sc.z >= over, t - sc.t0, t);
    for (const l of this.layers) draw(l, l.z >= over, t);
  }
}
