// The boil: a printed line is drawn again eight times a second, each time a little off, in three looks that repeat.
// The wobble is SVG's own turbulence (feTurbulence, fractalNoise, two octaves) moving each point of the line as
// feDisplacementMap moves its pixels. It is worked out here, once for a line and a look, and written into the line's
// path: as a filter it would be run again on every line of every frame, which a phone cannot keep up with.
import { s } from '../../engine/core.js';

// ---------------------------------------------------------------- SVG's turbulence
// (the reference code of the SVG specification: https://www.w3.org/TR/SVG11/filters.html#feTurbulenceElement)
const B = 256;
/** A seed's table: what fractal() reads. */
export function turbulence(seed) {
  const lattice = new Uint8Array(2 * B + 2), grad = [0, 1, 2, 3].map(() => new Float32Array(2 * (2 * B + 2)));
  let r = seed;
  const next = () => { r = 16807 * (r % 127773) - 2836 * Math.trunc(r / 127773); if (r <= 0) r += 2147483647; return r; };
  for (const g of grad) for (let i = 0; i < B; i++) {
    lattice[i] = i;
    const x = ((next() % (2 * B)) - B) / B, y = ((next() % (2 * B)) - B) / B, l = Math.hypot(x, y) || 1;
    g[2 * i] = x / l; g[2 * i + 1] = y / l;
  }
  for (let i = B - 1; i > 0; i--) { const j = next() % B, k = lattice[i]; lattice[i] = lattice[j]; lattice[j] = k; }
  for (let i = 0; i < B + 2; i++) { lattice[B + i] = lattice[i]; for (const g of grad) { g[2 * (B + i)] = g[2 * i]; g[2 * (B + i) + 1] = g[2 * i + 1]; } }
  return { lattice, grad };
}
const curve = t => t * t * (3 - 2 * t);
/** The turbulence's channels ga and gb (gradients of one table) at x, y, both -1 to 1, written into `out`. */
function noise2(lattice, ga, gb, x, y, out) {
  const tx = x + 4096, ty = y + 4096, ix = Math.floor(tx), iy = Math.floor(ty), rx = tx - ix, ry = ty - iy, sx = curve(rx), sy = curve(ry);
  const i = lattice[ix & 255], j = lattice[(ix + 1) & 255], y0 = iy & 255, y1 = (iy + 1) & 255;
  const a = 2 * lattice[i + y0], b = 2 * lattice[j + y0], c = 2 * lattice[i + y1], d = 2 * lattice[j + y1];
  const at = g => {
    const u0 = rx * g[a] + ry * g[a + 1], u1 = rx * g[c] + (ry - 1) * g[c + 1];
    const top = u0 + sx * ((rx - 1) * g[b] + ry * g[b + 1] - u0), low = u1 + sx * ((rx - 1) * g[d] + (ry - 1) * g[d + 1] - u1);
    return top + sy * (low - top);
  };
  out[0] = at(ga); out[1] = at(gb);
}
const one = [0, 0], two = [0, 0];
/** Two channels (0 to 3) of a fractal noise of two octaves at x, y, into `out`: 0 to 1, 0.5 in the mean. */
export function fractal({ lattice, grad }, freq, ca, cb, x, y, out) {
  noise2(lattice, grad[ca], grad[cb], x * freq, y * freq, one);
  noise2(lattice, grad[ca], grad[cb], 2 * x * freq, 2 * y * freq, two);
  out[0] = (one[0] + two[0] / 2 + 1) / 2; out[1] = (one[1] + two[1] / 2 + 1) / 2;
}

// ---------------------------------------------------------------- a path as cubic pieces
const NUMBER = /^[\s,]*([-+]?(?:\d+\.?\d*|\.\d+))/, FLAG = /^[\s,]*([01])/;
const ARGS = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
/** An arc as cubic pieces from (x0, y0), at most a quarter turn each (SVG 1.1, implementation notes F.6). */
function arc(out, x0, y0, rx, ry, rot, large, sweep, x, y) {
  if (x0 === x && y0 === y) return;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const f = (rot * Math.PI) / 180, c = Math.cos(f), n = Math.sin(f), dx = (x0 - x) / 2, dy = (y0 - y) / 2;
  const xp = c * dx + n * dy, yp = c * dy - n * dx, over = Math.sqrt((xp / rx) ** 2 + (yp / ry) ** 2);
  if (over > 1) { rx *= over; ry *= over; }
  const den = (rx * yp) ** 2 + (ry * xp) ** 2, k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, ((rx * ry) ** 2 - den) / den));
  const cxp = (k * rx * yp) / ry, cyp = (-k * ry * xp) / rx, cx = c * cxp - n * cyp + (x0 + x) / 2, cy = n * cxp + c * cyp + (y0 + y) / 2;
  const a0 = Math.atan2((yp - cyp) / ry, (xp - cxp) / rx);
  let da = Math.atan2((-yp - cyp) / ry, (-xp - cxp) / rx) - a0;
  if (sweep && da < 0) da += 2 * Math.PI; else if (!sweep && da > 0) da -= 2 * Math.PI;
  const m = Math.ceil(Math.abs(da) / (Math.PI / 2) - 1e-9), st = da / m, h = (4 / 3) * Math.tan(st / 4);
  const at = (u, v) => [cx + c * rx * u - n * ry * v, cy + n * rx * u + c * ry * v];
  for (let i = 0; i < m; i++) {
    const a = a0 + i * st, b = a + st, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    out.push([...at(ca - h * sa, sa + h * ca), ...at(cb + h * sb, sb - h * cb), ...(i === m - 1 ? [x, y] : at(cb, sb))]);
  }
}
/** A path's subpaths: { x, y, closed, pieces: [[x1, y1, x2, y2, x, y], ...] }. */
function cubics(d) {
  const subs = [];
  let sub = null, x = 0, y = 0, px = 0, py = 0, prev = '';  // px, py: the last curve's second handle
  const start = () => { if (!sub || sub.closed) subs.push(sub = { x, y, closed: false, pieces: [] }); };
  const line = (nx, ny) => { start(); sub.pieces.push([x + (nx - x) / 3, y + (ny - y) / 3, x + (2 * (nx - x)) / 3, y + (2 * (ny - y)) / 3, nx, ny]); x = nx; y = ny; };
  const cubic = p => { start(); sub.pieces.push(p); px = p[2]; py = p[3]; x = p[4]; y = p[5]; };
  const quad = (cx, cy, nx, ny) => { start(); sub.pieces.push([x + (2 * (cx - x)) / 3, y + (2 * (cy - y)) / 3, nx + (2 * (cx - nx)) / 3, ny + (2 * (cy - ny)) / 3, nx, ny]); px = cx; py = cy; x = nx; y = ny; };
  for (const [, letter, rest] of d.matchAll(/([a-z])([^a-z]*)/gi)) {
    const low = letter.toLowerCase(), rel = letter === low, n = ARGS[low], v = [];
    // (an arc's two flags are one digit each, and may be written against the number after them)
    for (let at = 0, m; (m = (low === 'a' && (v.length % 7 === 3 || v.length % 7 === 4) ? FLAG : NUMBER).exec(rest.slice(at))); at += m[0].length) v.push(Number(m[1]));
    if (low === 'z') { if (sub) { if (x !== sub.x || y !== sub.y) line(sub.x, sub.y); sub.closed = true; } prev = low; continue; }
    for (let i = 0; i + n <= v.length; i += n) {
      const a = v.slice(i, i + n), ox = rel ? x : 0, oy = rel ? y : 0;
      if (low === 'm' && i === 0) { x = a[0] + ox; y = a[1] + oy; subs.push(sub = { x, y, closed: false, pieces: [] }); }
      else if (low === 'm' || low === 'l') line(a[0] + ox, a[1] + oy);
      else if (low === 'h') line(a[0] + ox, y);
      else if (low === 'v') line(x, a[0] + oy);
      else if (low === 'c') cubic(a.map((q, k) => q + (k % 2 ? oy : ox)));
      else if (low === 's') cubic([...(prev === 'c' || prev === 's' ? [2 * x - px, 2 * y - py] : [x, y]), ...a.map((q, k) => q + (k % 2 ? oy : ox))]);
      else if (low === 'q') quad(a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy);
      else if (low === 't') { const [cx, cy] = prev === 'q' || prev === 't' ? [2 * x - px, 2 * y - py] : [x, y]; quad(cx, cy, a[0] + ox, a[1] + oy); }
      else if (low === 'a') { start(); const nx = a[5] + ox, ny = a[6] + oy; arc(sub.pieces, x, y, a[0], a[1], a[2], a[3], a[4], nx, ny); x = nx; y = ny; }
      prev = low;
    }
  }
  return subs;
}
/** The outline of a circle, an ellipse or a rounded rectangle as a path. */
export function outline(tag, a) {
  const v = k => Number(a[k] ?? 0);
  if (tag === 'path') return a.d;
  if (tag === 'rect') {
    const x = v('x'), y = v('y'), w = v('width'), h = v('height'), rx = Math.min(w / 2, Number(a.rx ?? a.ry ?? 0)), ry = Math.min(h / 2, Number(a.ry ?? a.rx ?? 0));
    if (!rx || !ry) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
    const c = (ex, ey) => `A${rx} ${ry} 0 0 1 ${ex} ${ey}`;
    return `M${x + rx} ${y}H${x + w - rx}${c(x + w, y + ry)}V${y + h - ry}${c(x + w - rx, y + h)}H${x + rx}${c(x, y + h - ry)}V${y + ry}${c(x + rx, y)}Z`;
  }
  const cx = v('cx'), cy = v('cy'), rx = tag === 'circle' ? v('r') : v('rx'), ry = tag === 'circle' ? v('r') : v('ry');
  return `M${cx + rx} ${cy}A${rx} ${ry} 0 0 1 ${cx - rx} ${cy}A${rx} ${ry} 0 0 1 ${cx + rx} ${cy}Z`;
}

/**
 * A shape's attributes with the shape dx, dy further on, worked into its outline: a transform of its own would cost
 * the browser a layer a shape, on every frame.
 */
export function moved(tag, a, dx, dy) {
  if (a.transform) return { ...a, transform: `translate(${dx} ${dy}) ${a.transform}` };
  const x = tag === 'rect' ? 'x' : 'cx', y = tag === 'rect' ? 'y' : 'cy', n = (v, by) => Math.round((Number(v ?? 0) + by) * 1000) / 1000;
  if (tag !== 'path') return { ...a, [x]: n(a[x], dx), [y]: n(a[y], dy) };
  const at = p => p.map((v, i) => n(v, i % 2 ? dy : dx)).join(' ');
  return { ...a, d: cubics(a.d).map(q => `M${at([q.x, q.y])}${q.pieces.map(p => `C${at(p)}`).join('')}${q.closed ? 'Z' : ''}`).join('') };
}

// ---------------------------------------------------------------- the lines
const LOOKS = [1, 2, 3].map(turbulence), RATE = 8;
/**
 * The looks still to be drawn, worked off a few milliseconds at a time while the page has nothing else to do: the film
 * opens at once, and no frame waits for them. (Safari has no requestIdleCallback.)
 */
const ahead = [], SLICE = 5;
const idle = globalThis.requestIdleCallback ?? (f => setTimeout(f, 30));
function workAhead() {
  for (const end = performance.now() + SLICE; ahead.length && performance.now() < end;) ahead.shift()();
  if (ahead.length) idle(workAhead);
}
/**
 * The boil of one drawing: `freq` of its noise, `scale` how far it moves a line in all (half of it to a side), both in
 * the line's own units. line(tag, attrs, parent) draws a shape's line as a path that boils; its `d` may be set again
 * at any time. step(t) puts every line in the look of film time t.
 */
export function boiler({ freq, scale }) {
  const lines = [], step = 0.16 / freq, n = [0, 0];  // (a piece no longer than a sixth of the noise's own wave)
  let look = 0, fresh = false;  // fresh: lines since the last step, not on the paper yet
  const moved = (table, x, y) => {
    // (the pixel at p shows the line's point p + scale (n(p) - 1/2): the p that shows this one)
    let mx = x, my = y;
    for (let i = 0; i < 2; i++) { fractal(table, freq, 0, 1, mx, my, n); mx = x - scale * (n[0] - 0.5); my = y - scale * (n[1] - 0.5); }
    return `${Math.round(mx * 100) / 100} ${Math.round(my * 100) / 100}`;
  };
  const drawn = (subs, table) => subs.map(({ x, y, closed, pieces }) => {
    const at = (px, py) => moved(table, px, py);
    let d = `M${at(x, y)}`;
    for (const p of pieces) {
      const k = Math.max(1, Math.ceil(Math.hypot(p[4] - x, p[5] - y) / step));
      if (k === 1) d += `C${at(p[0], p[1])} ${at(p[2], p[3])} ${at(p[4], p[5])}`;
      else {
        const P = u => { const v = 1 - u, a = v * v * v, b = 3 * v * v * u, c = 3 * v * u * u, e = u * u * u; return [a * x + b * p[0] + c * p[2] + e * p[4], a * y + b * p[1] + c * p[3] + e * p[5]]; };
        const D = u => { const v = 1 - u, a = v * v, b = 2 * v * u, c = u * u; return [a * (p[0] - x) + b * (p[2] - p[0]) + c * (p[4] - p[2]), a * (p[1] - y) + b * (p[3] - p[1]) + c * (p[5] - p[3])]; };
        for (let i = 0; i < k; i++) {
          const u = i / k, w = (i + 1) / k, a = P(u), b = i === k - 1 ? [p[4], p[5]] : P(w), da = D(u), db = D(w);
          d += `C${at(a[0] + da[0] / k, a[1] + da[1] / k)} ${at(b[0] - db[0] / k, b[1] - db[1] / k)} ${at(b[0], b[1])}`;
        }
      }
      x = p[4]; y = p[5];
    }
    return closed ? d + 'Z' : d;
  }).join('');
  return {
    line(tag, { d, x, y, width, height, r, rx, ry, cx, cy, ...attrs }, parent) {
      const el = s('path', attrs, parent), write = el.setAttribute, L = { d: outline(tag, { d, x, y, width, height, r, rx, ry, cx, cy }), looks: [], shown: false };
      const inLook = i => (L.looks[i] ??= drawn(cubics(L.d), LOOKS[i]));
      L.show = () => { L.shown = true; write.call(el, 'd', inLook(look)); };
      const put = d => { if (d === L.d) return; L.d = d; L.looks = []; if (L.shown) L.show(); };
      el.setAttribute = (name, v) => (name === 'd' ? put(v) : write.call(el, name, v));
      /** Draw another outline with the same pen in the same stroke. */
      el.join = (tag2, a) => put(L.d + outline(tag2, a));
      lines.push(L); fresh = true;
      if (!ahead.length) idle(workAhead);
      for (const i of LOOKS.keys()) ahead.push(() => inLook(i));
      return el;
    },
    step(t) {
      const next = Math.floor(t * RATE) % LOOKS.length;
      if (next === look && !fresh) return;
      look = next; fresh = false;
      for (const L of lines) L.show();
    },
  };
}
