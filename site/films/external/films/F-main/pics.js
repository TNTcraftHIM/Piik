// F-main · the cat cartoon the room watches together (catVideo), 阿点's Mona Lisa (drawPic, her 画板), 小圆's camera
// at the pier (pierPic, and its colours, PIER), and the print every picture inside a screen shares (printer, sprite;
// games.js prints 阿团's games with them): pale tints a little off register over a paper knockout, a blue line that
// boils eight times a second, each picture in its own units, less detail on the small screens. No real title,
// character, app or system; no words inside a picture. Every frame a pure function of film time (engine/ENGINE.md).
import { s } from '../../engine/core.js';
import { clamp, lerp, E, spring, ring, rng, TAU, blinkAt } from '../S-kit/kit.js';
import { boiler, moved, outline } from '../S-kit/boil.js';
import { PAPER, BLUE, PINK, YEL } from './look.js';
import { T, B } from './story.js';
import { mouse, pearlCat } from './eggs.js';

const f2 = v => (+v).toFixed(2);
const arc4 = q => (q <= 0 || q >= 1 ? 0 : 4 * q * (1 - q));

// ================================================================ the print
let UID = 0;
const show = (el, on) => { el.style.display = on ? '' : 'none'; };
const rad = d => (d * Math.PI) / 180;
const mod = (a, m) => ((a % m) + m) % m;

/**
 * A picture's print in its own units (u, a hundredth of its height): a layer's fills lie under its line; a shape is a
 * paper knockout, its colour a little off register and its blue line, which boils eight times a second (S-kit/boil.js).
 * On a small screen a unit is about a pixel: what the register and the boil move there is under the line, so a small
 * picture prints each colour once, in register, and its lines stand.
 */
export function printer(svg, lw, small = false) {
  const id = `fmPic${++UID}`;
  const defs = svg.querySelector(':scope > defs') || s('defs', {}, svg);
  const boil = small ? null : boiler({ freq: 0.18, scale: 0.6 });
  const line = (tag, attrs, parent) => {
    if (boil) return boil.line(tag, attrs, parent);
    const { x, y, width, height, r, rx, ry, cx, cy, ...pens } = attrs, el = s('path', { ...pens, d: outline(tag, attrs) }, parent);
    el.join = (tag2, a) => el.setAttribute('d', el.getAttribute('d') + outline(tag2, a));
    return el;
  };
  const pen = (w, colour) => ({ fill: 'none', stroke: colour, 'stroke-width': f2(w), 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  let nId = 0, last = null;  // last: the line of the shapes drawn last, its layer and its width
  const P = {
    defs, lw,
    uid: () => `${id}x${++nId}`,
    step(t) { boil?.step(t); },
    layer(parent) { const g = s('g', {}, parent); return { g, f: s('g', {}, g), l: s('g', {}, g) }; },
    shape(L, tag, attrs, colour, w = lw) {
      if (!small) s(tag, { ...attrs, fill: PAPER }, L.f);
      s(tag, { ...(small ? attrs : moved(tag, attrs, 0.42, 0.3)), fill: colour }, L.f);
      if (!w) return;
      // (neighbours in one pen are one stroke)
      if (!attrs.transform && last?.l === L.l && last.w === w && L.l.lastChild === last.el) { last.el.join(tag, attrs); return; }
      last = { l: L.l, w, el: line(tag, { ...attrs, ...pen(w, BLUE) }, L.l) };
      if (attrs.transform) last = null;
    },
    line(L, d, w = lw, colour = BLUE) { return line('path', { d, ...pen(w, colour) }, L.l); },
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
/** What moves as one, its fills in f and its line in l, by the transform on each of `parts`. */
function mover(f, l, parts) {
  let shown = null;
  return {
    f, l, L: { f, l },
    set(tr, on = true) {
      if (on !== shown) { for (const g of parts) g.style.display = on ? '' : 'none'; shown = on; }
      if (on) for (const g of parts) g.setAttribute('transform', tr);
    },
  };
}
/** A thing that moves in a layer with others: every fill of the layer lies under every line. */
export function sprite(L) { const f = s('g', {}, L.f), l = s('g', {}, L.l); return mover(f, l, [f, l]); }
/** A thing that moves in a layer of its own under `parent`. */
export function solo(P, parent) { const { g, f, l } = P.layer(parent); return mover(f, l, [g]); }
/** A cloud, its flat foot at y + 3k. */
const cloudD = (x, y, k) => `M${f2(x - 5 * k)} ${f2(y + 3 * k)}a${f2(4 * k)} ${f2(4 * k)} 0 0 1 ${f2(3 * k)} ${f2(-6.5 * k)}a${f2(5.5 * k)} ${f2(5.5 * k)} 0 0 1 ${f2(10 * k)} ${f2(-1 * k)}a${f2(4 * k)} ${f2(4 * k)} 0 0 1 ${f2(4.5 * k)} ${f2(7.5 * k)}Z`;
const heartD = k => `M0 ${f2(2.2 * k)}C${f2(-3.4 * k)} ${f2(-0.4 * k)} ${f2(-3 * k)} ${f2(-4 * k)} 0 ${f2(-2.3 * k)}C${f2(3 * k)} ${f2(-4 * k)} ${f2(3.4 * k)} ${f2(-0.4 * k)} 0 ${f2(2.2 * k)}Z`;
/** Seeded blink times between a and b, two to four seconds apart. */
const blinkTimes = (a, b, seed) => { const R = rng(seed), out = []; for (let t = a + R() * 1.5; t < b; t += 2.1 + R() * 1.7) out.push(+t.toFixed(3)); return out; };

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
 * yarn rolling and unravelling. The cat chases it, crouches with a wiggle, pounces (mid-air at v 1.0) as the yarn
 * bounces into the box; from v 3.0 the box rocks, the cat peeks out with the yarn on its head, its tail waving and
 * hearts rising, and from v 5.5 it ducks and pops up again. Every motion follows the video's time v, which set(v)
 * is given. Units: 100 to the picture's height.
 */
export function catVideo(svg, w, hh) {
  const u = hh / 100, W = w / u, small = w < 300;
  const P = printer(svg, small ? 0.75 : 0.5, small);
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
    // a picture (a cat with a pearl earring); a shelf with books and a small cactus, above the box
    pearlCat(P, room, 0.47 * W, 9.4);
    const shx = 0.6 * W, shy = 24;
    let x = shx + 1.4;
    for (const [bw, bh, c] of [[3, 9, '#9DB4F5'], [2.6, 7.6, '#FFA3CF'], [3.4, 10, '#FFE27A'], [2.8, 8.4, '#A6E6C0']]) { P.shape(room, 'rect', { x: f2(x), y: shy - bh, width: bw, height: bh, rx: 0.4 }, c); x += bw + 0.2; }
    P.shape(room, 'path', { d: `M${f2(shx + 19)} ${shy}h5l0.6-3.4h-6.2Z` }, '#FF9CC8');
    P.shape(room, 'rect', { x: f2(shx + 19.9), y: shy - 9.4, width: 3.2, height: 6.2, rx: 1.6 }, '#7AD49A', P.lw * 0.9);
    P.shape(room, 'rect', { x: f2(shx), y: shy, width: 26, height: 2, rx: 0.8 }, '#F5B47E');
  }
  P.shape(room, 'rect', { x: -2, y: FLOOR - 2.6, width: f2(W + 4), height: 2.6 }, '#FFFFFF');
  const wallMouse = small ? null : mouse(P, root, 71, FLOOR);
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
  const bbL = P.layer(boxBack);
  P.shape(bbL, 'path', { d: `M${f2(bx - 10)} ${by - 28}L${f2(bx - 8)} ${by - 40}H${f2(bx + 19.5)}L${f2(bx + 22)} ${by - 28}Z` }, '#F2C592');
  P.shape(bbL, 'path', { d: `M${f2(bx - 16)} ${by - 24}L${f2(bx - 10)} ${by - 28}H${f2(bx + 22)}L${f2(bx + 16)} ${by - 24}Z` }, '#8A5A3C');
  P.shape(bbL, 'path', { d: `M${f2(bx - 16)} ${by - 24}L${f2(bx - 27)} ${by - 30}L${f2(bx - 21)} ${by - 34}L${f2(bx - 10)} ${by - 28}Z` }, '#F2C592');
  const pkL = P.layer(boxBack);
  const pTail = tailLines(P, pkL);
  const pHead = sprite(pkL);
  const pFace = catHead(P, pHead.L, 0, LWC);
  const pYarn = yarnBall(P.layer(boxBack));
  pYarn.spin.set('rotate(25)');
  // the running cat: tail and legs behind its body, the head turned toward the yarn
  const catRoot = s('g', {}, root);
  const cBack = P.layer(catRoot), cBody = P.layer(catRoot), cHead = P.layer(catRoot);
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
  const yarn = yarnBall(P.layer(root));
  // the box, in front: its side, its front with the tape and a heart, the front flap; the paws on its edge
  const boxFront = s('g', {}, root);
  const bfL = P.layer(boxFront);
  P.shape(bfL, 'path', { d: `M${f2(bx + 16)} ${by - 24}L${f2(bx + 22)} ${by - 28}V${by - 4}L${f2(bx + 16)} ${by}Z` }, '#D49660');
  P.shape(bfL, 'rect', { x: f2(bx - 16), y: by - 24, width: 32, height: 24 }, '#E8B07A');
  s('rect', { x: f2(bx - 2.6), y: by - 24, width: 5.2, height: 24, fill: '#F6D3A2', opacity: 0.9 }, bfL.f);
  P.shape(bfL, 'path', { d: `M${f2(bx - 16)} ${by - 24}H${f2(bx + 16)}L${f2(bx + 14.5)} ${by - 19.5}H${f2(bx - 14.5)}Z` }, '#F2C592');
  P.shape(bfL, 'path', { d: heartD(1.25), transform: `translate(${f2(bx - 9)} ${by - 9})` }, PINK, 0.45);
  P.line(bfL, `M${f2(bx + 9)} ${by - 5}v-6m-1.8 1.8 1.8-1.8 1.8 1.8`, 0.45);
  const pawL = P.layer(boxFront);
  const paws = [-1, 1].map(() => {
    const sp = sprite(pawL);
    P.shape(sp.L, 'ellipse', { rx: 2.6, ry: 2 }, FUR, LWC);
    s('ellipse', { cx: 0, cy: 0.6, rx: 1.9, ry: 1.2, fill: CREAM }, sp.f);
    P.line(sp.L, 'M-0.7 0.6v1.1M0.7 0.6v1.1', 0.35);
    return sp;
  });
  const boxTr = wob => `rotate(${f2(wob)} ${f2(bx + 3 * BK)} ${by}) translate(${f2(bx)} ${by}) scale(${BK}) translate(${f2(-bx)} ${-by})`;
  // the thread over the box's edge, hearts, speed lines, the box's rustle (in the room's units)
  const fxL = P.layer(root);
  const boxThread = P.line(fxL, '', 0.6, YARN);
  const hearts = [0, 1, 2].map(() => { const sp = sprite(fxL); P.shape(sp.L, 'path', { d: heartD(1.5) }, PINK, 0.5); return sp; });
  const speed = [0, 1, 2].map(() => P.line(fxL, '', 0.6));
  const rustle = P.line(fxL, [[-20, -30, -3, -2], [-18, -36, -1.6, -3], [24, -31, 3, -2], [22, -37, 1.6, -3]].map(([dx, dy, ex, ey]) => { const [x, y] = B2(dx, dy); return `M${f2(x)} ${f2(y)}l${ex * BK} ${ey * BK}`; }).join(''), 0.6);
  const BLV = blinkTimes(4.3, 40, 23);
  // the chase in the room's units: the yarn rolls from YX0 to YR, then hops into the box; the cat runs to CX, creeps
  // to CL and leaps from there into the box; at v 1.0 (the pause) both are in the air, the cat's paws at the yarn
  const YX0 = 0.3 * W, YR = bx - 29, CX = 0.27 * W, CL = 0.3 * W, YIN = B2(2.4, -21.6);
  return {
    /** Draws the video at its own time v (s); the line boils by bt. */
    set(v, bt = v) {
      P.step(bt);
      // the room's small life, on the video's clock
      wCloud.setAttribute('transform', `translate(${f2(wx - 12 + mod(v * 2.2 + 8, ww + 24))} ${wy + 10})`);
      curtains.forEach(c => c.sp.set(`translate(${f2(c.ex)} ${wy}) skewX(${f2(1.6 * Math.sin(v * 1.3 + c.sd))})`));
      wallMouse?.set(v);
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
    },
  };
}

// ================================================================ 阿点's Mona Lisa
/**
 * 阿点's 画板 (picture units, a hundredth of the picture's height): the drawing app's tool strip at the left (its width)
 * and her artboard on the canvas (ART: its height and width, in the canvas's middle; its own units are picture units
 * from its top left). On it her own Mona Lisa (Leonardo's, public domain, in the Louvre), drawn flat in the film's
 * style after the painting's composition: a pyramid, her head at its apex, the body turned a quarter to her right (our
 * left), the arms its base. Her face an oval turned a little, its far side narrower and in shade, two small almond eyes
 * on us, no eyebrows, a short straight nose; her dark hair parted in the middle and falling in soft waves past her
 * shoulders under a thin dark veil, its hem across her brow; the dark dress with its wide gathered neckline and its
 * embroidered edge, the golden-brown pleated sleeves, the shawl over her left shoulder (our right); her hands folded,
 * the right lying over the left wrist, the painting's long fingers in a few soft lines (hers, not the cast's mitts);
 * behind her the loggia's parapet and the hazy land, its crags lower on our left, the winding road on our left and the
 * bridge on our right. It is done but for the mouth: her pen draws the last stroke, the closed half-smile with its
 * corners just lifted (SMILE: the stroke's path, how much deeper it smiles, when it starts), finished on T.drawn; then
 * the painting smiles wider, blushes and gives one wink (WINK_LISA: its eye, the near one, and the wink's length), and
 * stays smiling: her tile in 全员同屏 and her screen show it done, its eyes blinking now and then.
 */
export const ART = { tool: 12, h: 90, w: 62 };
const LISA = {
  haze: '#D3D9AE', hills: '#9AB6A0', water: '#C2D3BE', land: '#8F9E6B', earth: '#A68A58', road: '#E8DAA6', wall: '#B8A57B',
  hair: '#4A3424', strand: '#73533A', veil: '#1E120C', skin: '#EFCD92', shade: '#E2B97F', dress: '#3F3B29', pleat: '#5C5539',
  shawl: '#58523A', sleeve: '#A5793D', gold: '#C9A55C', ink: '#4A2F4F', blush: '#FF9FB4',
};
const SMILE = { from: [27.8, 30.8], c: [29.9, 31.5], to: [32.4, 30.6], big: 1.4, start: 0.12 };
const WINK_LISA = { eye: [33.4, 23.2], d: 0.34 };
/** Her marker's ink in the app's tool strip: her purple a step darker, so that it holds on the white canvas. */
const INK = '#7B52E0';
const fourStar = k => `M0 ${f2(-k)}L${f2(0.28 * k)} ${f2(-0.28 * k)}L${f2(k)} 0L${f2(0.28 * k)} ${f2(0.28 * k)}L0 ${f2(k)}L${f2(-0.28 * k)} ${f2(0.28 * k)}L${f2(-k)} 0L${f2(-0.28 * k)} ${f2(-0.28 * k)}Z`;
/** The smile's path, deepened by k (0 the stroke she draws, 1 the smile once the painting smiles). */
const smileD = k => `M${SMILE.from[0] - 0.4 * k} ${f2(SMILE.from[1] - 0.6 * k)}Q${SMILE.c[0]} ${f2(SMILE.c[1] + SMILE.big * k)} ${SMILE.to[0] + 0.4 * k} ${f2(SMILE.to[1] - 0.6 * k)}`;
/**
 * 阿点's 画板 in a w × hh svg: the app's canvas and tools, her Mona Lisa being finished or done, her pen while she
 * draws. mid / eye: the painting's middle across and the winking eye (picture units).
 */
export function drawPic(svg, w, hh) {
  const u = hh / 100, W = w / u, small = w < 300;
  const P = printer(svg, small ? 0.8 : 0.5, small);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, svg);
  const ax = ART.tool + (W - ART.tool) / 2 - ART.w / 2, ay = (100 - ART.h) / 2;
  // the canvas with its faint grid; the tool strip: the pen in use, two more tools, her four colours
  s('rect', { x: -1, y: -1, width: f2(W + 2), height: 102, fill: '#F4F1EA' }, root);
  if (!small) s('rect', { x: ART.tool, y: 0, width: f2(W - ART.tool), height: 100, fill: P.dots('#E2DDF0', 6, 0.45) }, root);
  const bar = P.layer(root);
  P.shape(bar, 'rect', { x: -2, y: -2, width: ART.tool + 2, height: 104 }, '#EEF0F6');
  P.shape(bar, 'circle', { cx: ART.tool / 2, cy: 10, r: 4.2 }, '#E3D6FF');
  P.line(bar, `M${f2(ART.tool / 2 - 1.8)} 11.8l3.6-3.6`, 1.1, INK);
  P.shape(bar, 'rect', { x: ART.tool / 2 - 2.4, y: 19, width: 4.8, height: 3.2, rx: 1 }, '#FFFFFF');
  P.shape(bar, 'path', { d: `M${f2(ART.tool / 2 - 2.2)} 30.4h4.4l-0.8 3.6h-2.8Z` }, '#FFFFFF');
  [LISA.hair, LISA.skin, LISA.dress, LISA.hills].forEach((c, i) => P.shape(bar, 'circle', { cx: ART.tool / 2, cy: 58 + i * 8, r: 2.4 }, c));
  // the artboard: her portrait, in its own units from its top left
  const art = s('g', { transform: `translate(${f2(ax)} ${f2(ay)})` }, root);
  // (A: everything behind her right hand and its sleeve, which lie on top in H; a stroke that a later fill of its own
  // layer must cover is drawn in among the fills, `under`)
  const A = P.layer(art), H = P.layer(art);
  const fill = (d, c, L = A) => P.shape(L, 'path', { d }, c, 0);
  const ln = (d, wd, c = LISA.ink, L = A) => P.line(L, d, wd, c);
  const under = (d, c, wd, more = {}) => s('path', { d, fill: 'none', stroke: c, 'stroke-width': wd, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...more }, A.f);
  // behind her: the haze, the far crags (lower on our left), the lake, the land, the winding road on our left and the
  // bridge on our right, the loggia's parapet
  s('rect', { x: 0, y: 0, width: ART.w, height: ART.h, fill: LISA.haze }, A.f);
  fill('M0 31Q3 27 6 28.4T12 25.6T18 27.4T24 22.4H38L41.6 17.6Q44.6 14.6 47.6 17.4T53.6 15.2T62 18.6V46H0Z', LISA.hills);
  fill('M40 33.6Q50 31.6 62 32.6V36.4Q51 35.4 40 36.4Z', LISA.water);
  fill('M0 39.4Q8 34.6 16 37.4T30 35.4T46 35.2T62 34.4V46H0Z', LISA.land);
  fill('M0 42.4Q12 39.6 24 42.4H38Q50 39.6 62 41.6V46H0Z', LISA.earth);
  under('M2.4 45Q9.4 42.6 6.4 40.4Q3.4 38.2 8.6 36.4Q12.4 35 10.6 32.8', LISA.road, 1.3);
  under('M45.6 38.2H58.4M46 40.8q1.9-2.6 3.8 0q1.9-2.6 3.8 0q1.9-2.6 3.8 0', LISA.road, 0.8);
  fill('M0 45H62V90H0Z', LISA.wall);
  // her dress: broad sloping shoulders, the body widening to her arms and the frame's foot, the wide neckline and the
  // bodice's pleats under it
  fill('M19.2 42.6C14.4 43.8 10.4 46.4 8.2 50.4C5.4 55 3.6 62 3 70L0 77V90H62V77L59 70C58.4 62 56.6 55 53.8 50.4C51.6 46.4 47.6 43.8 42.8 42.6Q31 50.2 19.2 42.6Z', LISA.dress);
  under('M26 47.6L25.2 52.2M29 48.6L28.8 53.4M32.6 48.6L33 53.4M35.8 47.6L36.6 52.2', LISA.pleat, 0.35);
  // her left arm (our right): its pleated sleeve, the forearm under her right hand; the shawl over that shoulder
  fill('M53.4 50.2C57 53 59 58.6 59.4 64.6C59.8 71.4 59.4 77 56.4 80.4C52.4 85 45.4 85.8 38.6 85L37.6 78.8C43.6 78.8 48.8 76 51 71C52.2 67.4 51.4 60 49.6 54.4C50.6 52.4 52 51 53.4 50.2Z', LISA.sleeve);
  under('M55 64.6Q53.6 72.6 48.6 76.6M57.4 68.6Q56.4 77.4 47 80.6M50.8 79.4Q46.2 81.6 40.8 82.8M53 82.2Q47.4 84.6 41.4 84.6', LISA.ink, 0.32);
  fill('M42.6 43.2C48 44 53.6 46.8 56.4 51.6C58.2 55 58.8 59.4 58.6 64C57 66.6 55 67.8 53 67.4C52.4 61.6 50.4 56.4 46.8 52C45.6 50.4 44.2 48.6 42.6 47.4Z', LISA.shawl);
  under('M46.4 46.2Q53 49.6 55.4 57.6M45.6 48.8Q50.6 53.2 52.8 61.6', LISA.ink, 0.32);
  // her neck, short, the shade under her chin, the chest down to the neckline and its embroidered edge
  fill('M26.4 30.4C26.6 33.6 26 36.2 24.6 38.4C22.8 40.4 21 41.8 19.2 42.6Q31 50.2 42.8 42.6C40.8 41.8 39 40.4 37.2 38.4C35.6 36.2 35 33.6 35.2 30.4Z', LISA.skin);
  // (a shade is laid on plain, without the print's knockout, so that its edge stays soft and never reads as a line)
  const shade = d => s('path', { d, fill: LISA.shade, opacity: 0.75 }, A.f);
  shade('M26.4 31.6C28.4 34.8 32.6 35.2 35 32C34.9 33.8 35 35.2 35.6 36.4C32.4 37.8 28.6 37.6 25.8 36Z');
  under('M19.2 42.6Q31 50.2 42.8 42.6', LISA.ink, 0.4);
  under('M19.8 43.6Q31 51.2 42.2 43.6', LISA.gold, 0.85, { 'stroke-dasharray': '0.9 0.6', 'stroke-linecap': 'butt' });
  // her hair, parted in the middle (a little more of it on the near side), falling in soft waves past her shoulders
  fill('M30.4 8.4C36.8 8.4 40.8 13 41 20.2C41.2 26.6 40.8 31.6 42.2 36.2C43.4 40.2 46 43 47.2 47C47.6 48.6 46.6 49.8 45.2 49.4C44.4 50.6 42.6 50.4 42 49.2C40.2 47 39 43.4 38.2 39.6C37.6 36.4 35.8 34 35.2 30.6H26.4C25.8 34 24.6 36.4 22.2 39.6C21.6 43.4 20.8 47 19.2 49.2C18.6 50.4 16.8 50.6 16 49.4C14.6 49.8 13.6 48.6 14 47C15.2 43 17.8 40.2 19 36.2C20.4 31.6 20 26.6 20.2 20.2C20.4 13 24.2 8.4 30.4 8.4Z', LISA.hair);
  // her face, turned a little to our left: the far side narrower and its cheek in shade; the hair framing her brow
  fill('M30 14C34.6 14 37.6 18 37.6 23.4C37.6 29 34 34.2 29.6 34.2C25.8 34.2 23.4 29.4 23.4 23.6C23.4 18.2 26 14 30 14Z', LISA.skin);
  shade('M23.4 23.6C23.4 29.4 25.8 34.2 29.6 34.2C27.2 33.2 25.6 30.4 25.2 26.6C25 24.6 24.8 21.6 24.8 19.6C23.8 20.6 23.4 22 23.4 23.6Z');
  // (the hair over her brow is the same print as the hair behind: laid on plain, so no paper edge shows between them)
  s('path', { d: 'M23.5 26.6C23.6 22 24.6 18.6 26.4 16.4C27.6 15.2 28.8 14.6 30 14.6C31.4 14.6 32.8 15.2 34.2 16.4C36.2 18.6 37.2 22 37.4 26.4H38.6C38.8 16 35.2 11.6 30.2 11.6C25.2 11.6 22 16 22.2 26.6Z', fill: LISA.hair }, A.f);
  // the veil: a dark gauze over the hair, its hem crossing her brow just under the parting
  const HEM = 'M23.2 24C23.4 18.6 26 15.4 30 15.4C34 15.4 36.8 18.4 37.4 23.8';
  s('path', { d: `${HEM}C39.2 21 40.6 17.4 40.4 14.6C39 10.4 35.2 8.6 30.4 8.6C25.6 8.6 21.8 10.4 20.4 14.6C20.2 17.6 21.4 21 23.2 24Z`, fill: LISA.veil, opacity: 0.3 }, A.f);
  // her left hand under her right, its fingers curled at our left
  fill('M39.4 78.8C35.2 80.6 30.6 81.8 27.2 82.6C25.4 83 24.4 84.2 24.8 85.2C25.6 86.2 28 86 30.6 85.6C33.6 85.2 36.6 84.8 39 84Z', LISA.skin);
  // her right arm (our left) on top: its pleated sleeve and the right hand lying over her left wrist
  fill('M8.6 50.2C5 53 3 58.6 2.6 64.6C2.2 71.4 2.6 76.2 5.4 79.4C9 83.6 16.6 84 24.6 82.8L23.6 75.4C18 75 13 72.8 11 68.4C9.8 65 10.6 60 12.4 54.4C11.4 52.4 10 51 8.6 50.2Z', LISA.sleeve, H);
  const RIGHT_HAND = 'M23.6 76.4C27.6 75.2 31.8 74.8 35.4 75.6C38.4 76.2 40.8 77.4 42 78.8C42.6 79.6 41.8 80.6 40.8 80.4C38.4 80.2 35.6 80.6 32.8 81.2C29.8 81.8 26.8 82.2 24.2 81.8Z';
  fill(RIGHT_HAND, LISA.skin, H);
  // her lines, in her dark plum: the face below the hair, the hair's edge and its waves, the parting, the veil's hem,
  // the nose, the hands and their fingers, the near sleeve's pleats
  ln('M23.4 23.6C23.4 29.4 25.8 34.2 29.6 34.2C34 34.2 37.6 29 37.6 23.4', 0.5);
  ln('M16 49.4C14.6 49.8 13.6 48.6 14 47C15.2 43 17.8 40.2 19 36.2C20.4 31.6 20 26.6 20.2 20.2C20.4 13 24.2 8.4 30.4 8.4C36.8 8.4 40.8 13 41 20.2C41.2 26.6 40.8 31.6 42.2 36.2C43.4 40.2 46 43 47.2 47C47.6 48.6 46.6 49.8 45.2 49.4', 0.5);
  ln('M21.4 24Q20.2 30 21.4 34.6Q22.6 38.4 20.6 42.4Q19.2 45.4 17.6 47.6M39.6 24Q40.8 30 39.6 34.6Q38.8 38.4 41.2 42.4Q42.6 45.4 44 47.6M30 9.4V14.4', 0.4, LISA.strand);
  ln(HEM, 0.28);
  ln('M30.1 24.2L29.5 27.6', 0.4);
  ln('M29.1 28.2Q29.9 28.6 30.7 28.1', 0.3);
  ln('M39.4 78.8C35.2 80.6 30.6 81.8 27.2 82.6C25.4 83 24.4 84.2 24.8 85.2C25.6 86.2 28 86 30.6 85.6C33.6 85.2 36.6 84.8 39 84M26.6 84.2Q29 84.6 31.6 84.2', 0.36);
  ln(RIGHT_HAND, 0.4, LISA.ink, H);
  ln('M34.2 77Q38 77.6 41.2 79M33.4 78.8Q36.8 79.2 40.2 80', 0.3, LISA.ink, H);
  ln('M7 64.6Q8.2 72.6 13.6 76.6M4.8 68.6Q5.8 77.4 15 80.4M11.4 77.8Q16 79.4 21.6 79.4M10.6 81Q15.6 82.4 21.4 81.8', 0.32, LISA.ink, H);
  // the eyes, small almonds looking at us (blinking, the near one winking), the cheeks, the smile
  const eyes = [[27, 23.2], WINK_LISA.eye].map(([x, y]) => {
    const g = s('g', { transform: `translate(${x} ${y})` }, A.f);
    const open = s('ellipse', { cx: 0.25, rx: 0.95, ry: 0.85, fill: '#3B2A20' }, g);
    const lid = s('path', { d: 'M-1.9 0.2Q-0.4 -1.3 1.9 -0.1M-1.4 0.6Q0.3 1.2 1.5 0.5', fill: 'none', stroke: LISA.ink, 'stroke-width': 0.36, 'stroke-linecap': 'round' }, g);
    const shut = s('path', { d: 'M-1.7 0.3Q0 -1.3 1.7 0.3', fill: 'none', stroke: LISA.ink, 'stroke-width': 0.6, 'stroke-linecap': 'round' }, g);
    return { open, lid, shut, x };
  });
  const cheeks = s('g', {}, A.f);
  for (const x of [26.4, 34.2]) s('ellipse', { cx: x, cy: 28.2, rx: 1.8, ry: 1, fill: LISA.blush, opacity: 0.7 }, cheeks);
  const smile = s('path', { d: smileD(0), fill: 'none', stroke: LISA.ink, 'stroke-width': 0.6, 'stroke-linecap': 'round', pathLength: 1, 'stroke-dasharray': '1 1' }, A.f);
  // two doodled sparkles beside her once she smiles
  const sparkL = P.layer(art);
  const sparkles = [[52, 14, 3.6], [9, 30, 2.6]].map(([x, y, k]) => { const sp = sprite(sparkL); P.shape(sp.L, 'path', { d: fourStar(k) }, YEL); return { sp, x, y }; });
  // her pen: the app's cursor, its tip on the smile, its body up and to the right
  const penL = P.layer(art);
  const pen = sprite(penL);
  P.shape(pen.L, 'path', { d: 'M0 0L1.6 -4.6L4.6 -1.6Z' }, '#3A2F6B');
  P.shape(pen.L, 'path', { d: 'M1.6 -4.6L12.6 -15.6Q14.6 -17.6 16.6 -15.6Q18.6 -13.6 16.6 -11.6L4.6 -1.6Z' }, '#C9B3FF');
  /** How much of the smile stands at t (0 to 1), and where the pen's tip is on it. */
  const drawnAt = t => (t >= T.drawn ? 1 : E.io2(clamp((t - SMILE.start) / (T.drawn - SMILE.start))));
  const tipAt = p => { const [x0, y0] = SMILE.from, [cx1, cy1] = SMILE.c, [x1, y1] = SMILE.to, q = 1 - p; return [q * q * x0 + 2 * q * p * cx1 + p * p * x1, q * q * y0 + 2 * q * p * cy1 + p * p * y1]; };
  return {
    set(t, bt = t) {
      P.step(bt);
      const p = drawnAt(t), q = t - T.drawn, isDone = q >= 0;
      // the stroke, then the smile widening as the painting smiles
      const wide = isDone ? spring(q, 0.45, 4) : 0;
      smile.setAttribute('d', smileD(wide));
      smile.setAttribute('stroke-dashoffset', f2(1 - p));
      cheeks.setAttribute('opacity', f2(clamp(wide)));
      // its eyes: open; the one wink on the smile; blinks later on
      const gaze = gazeAt(t), wink = isDone && q < WINK_LISA.d, blink = isDone ? blinkAt(t, BLINK_DRAW) : 0;
      eyes.forEach((e, i) => {
        const shut = i === 1 && wink;
        e.open.style.display = shut ? 'none' : ''; e.lid.style.display = shut ? 'none' : ''; e.shut.style.display = shut ? '' : 'none';
        if (!shut) { e.open.setAttribute('ry', f2(0.85 * (1 - 0.9 * blink))); e.open.setAttribute('cx', f2(0.25 + gaze)); }
      });
      sparkles.forEach(({ sp, x, y }, i) => {
        const k = isDone ? spring(q - 0.08 - i * 0.06, 0.4, 3.4) * (1 + 0.12 * Math.sin(t * 7 + i * 2)) : 0;
        sp.set(`translate(${f2(x)} ${f2(y)}) scale(${f2(Math.max(0.01, k))})`, k > 0.02);
      });
      // (the pen draws, then lifts away up and to the right)
      const lift = clamp(q / 0.25);
      if (lift < 1) {
        const [x, y] = tipAt(p);
        pen.set(`translate(${f2(x + 10 * E.in2(lift))} ${f2(y - 10 * E.in2(lift))})`);
        pen.f.setAttribute('opacity', f2(1 - lift)); pen.l.setAttribute('opacity', f2(1 - lift));
      } else pen.set('', false);
    },
    mid: ax + ART.w / 2,
    eye: [ax + WINK_LISA.eye[0], ay + WINK_LISA.eye[1]],
  };
}
/**
 * Where the painting looks (its eyes' shift, to our right): her eyes follow what goes on. At us, then across to the fight
 * beside her in the grid; once it is opened big, back at it from the side; at its K.O. on the last pages.
 */
const GAZE = [[B.multi + 0.55, 0.95], [T.focusClick + 0.2, -0.95], [B.together, 0], [B.list + 0.3, 0.95]];
const gazeAt = t => GAZE.reduce((g, [t0, to]) => lerp(g, to, E.io2(clamp((t - t0) / 0.14))), 0);
const BLINK_DRAW = blinkTimes(T.drawn + 0.9, B.remote, 31);

// ================================================================ 小圆's pier
/**
 * The pier at sunset, one picture for every place that shows it: her camera's picture (portrait, her phone held
 * upright, pillarboxed in a wider frame: her phone in the opening, the source sheet's preview, her tile and her screen
 * in the room), drawn as a phone's photo of a real evening (SHOT): the sky from dusk blue down to gold, long clouds lit
 * from under, the low sun on the horizon in its glow, a headland and a sailboat dark against it, the sea with the sun's
 * path of light on it, the lens's flare across the frame and its darker corners. In front, the pier's railing: a top
 * plank with its grain and its sunlit edge, posts with a rope slung between them. The gulls about (GULLS: each one's
 * path across the picture, its period). The opening's gull comes out of the sun toward her (T.cuts[0] to T.bang,
 * growing, gone past her); after the opening the cone it stole lies spilt on the plank, and on T.phoneUp the thief lands
 * beside it right in front of her lens, a fry in its beak, and stares into it (LANDER: its drop, its head's tilts, its
 * blinks). PIER: the colours (the big shots in pier.js use them too; gold: the opening's sky, before the sun is down;
 * chip: the fry in the gull's beak, paler than the beak).
 */
export const PIER = {
  sky: ['#8C88D2', '#EC98B5', '#FFA56F', '#FFDA94'], gold: ['#FFA766', '#FFC98A', '#FFE6BA'], sun: '#FFF6C9', halo: '#FFD27A',
  sea: ['#F6B48B', '#86A2D3', '#4A74B4'], seaD: '#36609A', glit: '#FFEBA6', cloud: '#E99BB7', cloudLit: '#FFCB98', land: '#6F5C9F',
  rail: '#C9864A', railD: '#A86A36', grain: '#8C5428', lit: '#FFC47E', rope: '#E8C792', ropeD: '#A98250', fry: '#FFD23F', chip: '#FFE68C',
  boat: '#FCFCFA', gull: '#FCFCFA', shade: '#D8DCEC', mantle: '#A9B4CA', wing: '#B9C3D6', wingFar: '#A7B1C6', tip: '#3A3F68',
  beak: '#FFC23D', spot: '#FF5A4E', feet: '#FF9B7B', rec: '#FF3B3B',
};
/** The gulls about (picture fractions: a start across, a height; their drift a second, their flap a second). */
const GULLS = [[0.15, 0.2, 0.05, 2.6], [0.7, 0.13, -0.04, 3.1], [0.45, 0.3, 0.035, 2.2]];
const LANDER = { at: T.phoneUp, drop: 0.22, tilt: [T.phoneUp + 0.7, T.phoneUp + 1.6, T.phoneUp + 2.6], blinks: [T.phoneUp + 1.1, T.phoneUp + 2.2] };
/**
 * Her camera's picture (picture units, 100 high): the horizon; the sun (across, radius, its glow's radius); the plank
 * (its top, its depth), the posts (their step, their width, the rope's height on them and its sag); the lander (across,
 * its size); the stolen cone on the plank (across, its turn, its size); the lens's flare: its spots on the line from
 * the sun toward a point low on the left (that point, across and down; each spot's way along, radius, opacity).
 */
const SHOT = {
  horizon: 52, sun: [0.62, 5.4, 34], plank: [72.5, 5.4], posts: [16, 4.2, 84.5, 4.6], lander: [0.42, 1.5], cone: [0.8, 0, 0.9],
  flare: { to: [0.2, 90], spots: [[0.3, 1.3, 0.34], [0.5, 3.4, 0.15], [0.75, 1.9, 0.24], [0.95, 5.2, 0.1]] },
};
/** A gull in flight, side on (its units; wings up or down by flap, -1 to 1), slender tapered silhouette pointing toward +x. */
export function gullFly(parent, k = 1) {
  const g = s('g', {}, parent);
  const backWing = s('path', { d: '', fill: PIER.wingFar, stroke: PIER.tip, 'stroke-width': 0.45 / k, 'stroke-linejoin': 'round' }, g);
  s('path', { d: 'M-3.8 0.2 C-2.2 -1.2 1.2 -1.3 3.4 -0.1 C1.8 1.2 -1.6 1.3 -3.8 0.2 Z', fill: PIER.gull, stroke: PIER.tip, 'stroke-width': 0.42 / k }, g);
  s('path', { d: 'M3.2 -0.25 L4.5 0.05 L3.1 0.35 Z', fill: PIER.beak }, g);
  const wings = s('path', { d: '', fill: PIER.wing, stroke: PIER.tip, 'stroke-width': 0.5 / k, 'stroke-linejoin': 'round' }, g);
  const tips = s('path', { d: '', fill: 'none', stroke: PIER.tip, 'stroke-width': 0.72 / k, 'stroke-linecap': 'round' }, g);
  return {
    g,
    set(flap) {
      const y = -3.4 * flap;
      backWing.setAttribute('d', `M-0.4 -0.3 Q-1.6 ${f2(y * 0.75 - 0.8)} -4.2 ${f2(y * 0.65)} Q-2.2 ${f2(y * 0.1 - 0.2)} 0.8 -0.2 Z`);
      wings.setAttribute('d', `M-0.2 -0.1 Q-1.4 ${f2(y - 0.6)} -4.8 ${f2(y * 0.85)} Q-2.4 ${f2(y * 0.18 + 0.15)} 1.2 0.1 Z`);
      tips.setAttribute('d', `M-3.6 ${f2(y * 0.78)} L-4.8 ${f2(y * 0.85)}`);
    },
  };
}
/**
 * The gull standing face on (its units: feet at 0 0 on the plank's top, about 30 high), the one that stole her fries:
 * white head and chest shaded on the side away from the sun and rimmed with its light on the other, its grey back
 * showing as the folded wings at its sides with their black tips crossed under its tail, pink webbed feet gripping the
 * plank's edge, a yellow beak with the red spot holding a fry across it, and its cheek: lids half down over both eyes,
 * one brow cocked. It stares at whoever looks at it. Its head is a layer over the body's line (no line of the body
 * shows through it); set(transform, shown) places both.
 */
function gullFront(P, L) {
  const sp = sprite(L);
  const over = P.layer(L.g), head = sprite(over);
  for (const sd of [-1, 1]) P.shape(sp.L, 'path', { d: `M${sd * 2.6} -5.6L${sd * -7.6} 2L${sd * -6} 3.1L${sd * 4.8} -3.4Z` }, PIER.tip, 0);
  const BODY = 'M0 -19.6C6.4 -19.6 9.6 -14 9.2 -8.6C8.8 -3 5 0 0 0C-5 0 -8.8 -3 -9.2 -8.6C-9.6 -14 -6.4 -19.6 0 -19.6Z';
  P.shape(sp.L, 'path', { d: BODY }, PIER.gull);
  const inBody = s('g', { 'clip-path': P.clip(cp => s('path', { d: BODY }, cp)) }, sp.L.f);
  s('ellipse', { cx: -8.4, cy: -9, rx: 6, ry: 12, fill: PIER.shade }, inBody);
  s('ellipse', { cx: 9.6, cy: -10, rx: 2.2, ry: 10, fill: PIER.lit, opacity: 0.75 }, inBody);
  for (const sd of [-1, 1]) {
    P.shape(sp.L, 'path', { d: `M${sd * 5.4} -17.8Q${sd * 11.8} -12 ${sd * 9.8} -3.2Q${sd * 8.6} -0.5 ${sd * 6.6} -1.1Q${sd * 5.4} -9 ${sd * 5.4} -17.8Z` }, PIER.mantle);
    s('path', { d: `M${sd * 10.1} -5.4Q${sd * 9.6} -2.1 ${sd * 7.7} -1L${sd * 6.7} -1.2Q${sd * 6.3} -3.4 ${sd * 6.2} -5.4Z`, fill: PIER.tip }, sp.L.f);
    s('circle', { cx: sd * 8.5, cy: -3.6, r: 0.55, fill: PAPER }, sp.L.f);
    s('path', { d: `M${sd * 6.2} -15.6Q${sd * 9.4} -12 ${sd * 8.8} -7`, fill: 'none', stroke: PAPER, 'stroke-width': 0.45, opacity: 0.7, 'stroke-linecap': 'round' }, sp.L.f);
  }
  for (const sd of [-1, 1]) {
    const x = sd * 2.9;
    s('path', { d: `M${f2(x)} -1.9V-0.4`, stroke: PIER.feet, 'stroke-width': 1.1, 'stroke-linecap': 'round' }, sp.L.f);
    s('path', { d: `M${f2(x - 2.5)} 0.1L${f2(x)} -0.9L${f2(x + 2.5)} 0.1L${f2(x + 2.7)} 2.5Q${f2(x + 1.35)} 1.7 ${f2(x)} 2.7Q${f2(x - 1.35)} 1.7 ${f2(x - 2.7)} 2.5Z`, fill: PIER.feet, stroke: BLUE, 'stroke-width': 0.32, 'stroke-linejoin': 'round' }, sp.L.f);
  }
  const hd = head.L;
  const HEAD = { cx: 0, cy: -24, r: 6.6 };
  P.shape(hd, 'circle', HEAD, PIER.gull);
  const inHead = s('g', { 'clip-path': P.clip(cp => s('circle', HEAD, cp)) }, hd.f);
  s('circle', { cx: -6.6, cy: -23.4, r: 5.4, fill: PIER.shade }, inHead);
  s('circle', { cx: 7.4, cy: -24.4, r: 2.6, fill: PIER.lit, opacity: 0.7 }, inHead);
  const eyes = [-2.7, 2.7].map(x => {
    const e = s('g', {}, hd.f);
    s('circle', { cx: x, cy: -25, r: 1.55, fill: PAPER, stroke: PIER.tip, 'stroke-width': 0.3 }, e);
    s('circle', { cx: x, cy: -24.7, r: 0.9, fill: PIER.tip }, e);
    s('circle', { cx: f2(x - 0.3), cy: -25, r: 0.28, fill: PAPER }, e);
    s('path', { d: `M${f2(x - 1.75)} -25.2Q${f2(x)} -25.9 ${f2(x + 1.75)} -25.2V-26.8H${f2(x - 1.75)}Z`, fill: PIER.gull }, e);
    s('path', { d: `M${f2(x - 1.6)} -25.2Q${f2(x)} -25.9 ${f2(x + 1.6)} -25.2`, fill: 'none', stroke: PIER.tip, 'stroke-width': 0.4, 'stroke-linecap': 'round' }, e);
    return e;
  });
  s('path', { d: 'M-4.6 -28.4Q-2.8 -30.2 -0.9 -28.9', fill: 'none', stroke: PIER.tip, 'stroke-width': 0.6, 'stroke-linecap': 'round' }, hd.f);
  s('path', { d: 'M1 -27.6L4.5 -27.9', fill: 'none', stroke: PIER.tip, 'stroke-width': 0.6, 'stroke-linecap': 'round' }, hd.f);
  // Solid golden crispy fry held across the gull's beak (no off-register white gap)
  const beakFry = s('g', { transform: 'rotate(-16 0 -19.4)' }, hd.f);
  s('rect', { x: -3.6, y: -20.6, width: 15.2, height: 2.3, rx: 0.65, fill: '#FFD34D' }, beakFry);
  s('rect', { x: -3.2, y: -19.3, width: 14.4, height: 0.9, rx: 0.35, fill: '#E39323' }, beakFry);
  s('rect', { x: -2.2, y: -20.3, width: 10.6, height: 0.55, rx: 0.25, fill: '#FFF4B8', opacity: 0.8 }, beakFry);
  s('rect', { x: -3.6, y: -20.6, width: 15.2, height: 2.3, rx: 0.65, fill: 'none', stroke: BLUE, 'stroke-width': 0.45 }, beakFry);
  P.shape(hd, 'path', { d: 'M-2.6 -22.6Q0 -21.2 2.6 -22.6L0.45 -16.9Q0 -16.3 -0.45 -16.9Z' }, PIER.beak);
  s('circle', { cx: 0.15, cy: -17.9, r: 0.55, fill: PIER.spot }, hd.f);
  return {
    head, eyes,
    set(tr, on = true) { sp.set(tr, on); show(over.g, on); if (on) over.g.setAttribute('transform', tr); },
  };
}
/** The carton she lost, on its side on the plank, golden fries spilt out (its units: foot at 0 0, mouth to the left). */
function lyingCone(P, L) {
  const sp = sprite(L);
  const miniFry = (x, y, w, h, r, base = '#FFD34D', shade = '#E39323') => {
    const fg = s('g', { transform: `translate(${x} ${y}) rotate(${r})` }, sp.L.f);
    s('rect', { x: -w / 2, y: -h / 2, width: w, height: h, rx: 0.4, fill: base }, fg);
    s('rect', { x: -w / 2 + 0.2, y: 0.05, width: w - 0.4, height: h / 2 - 0.1, rx: 0.2, fill: shade }, fg);
    s('rect', { x: -w / 2 + 0.8, y: -h / 2 + 0.18, width: w * 0.6, height: 0.3, rx: 0.15, fill: '#FFF4B8', opacity: 0.78 }, fg);
    s('rect', { x: -w / 2, y: -h / 2, width: w, height: h, rx: 0.4, fill: 'none', stroke: BLUE, 'stroke-width': 0.38 }, fg);
  };
  for (const [x, y, r, b, sh] of [
    [-11.8, -0.7, 3, '#FFD34D', '#E39323'],
    [-9.2, -4.5, -24, '#F2AE2E', '#D9821E'],
    [-10.6, -2.3, -10, '#FFD34D', '#E39323'],
    [-14.8, -1.2, 11, '#F2AE2E', '#D9821E'],
    [-8.4, -1.1, 18, '#FFD34D', '#E39323'],
    [-13.1, -3.2, -16, '#FFD34D', '#E39323'],
    [-15.6, -0.4, -4, '#F2AE2E', '#D9821E'],
  ]) miniFry(x, y, 7.2, 1.35, r, b, sh);
  const CONE = 'M-6.6 -6.8 L6.8 -1.8 Q7.6 -0.8 6.6 -0.2 L-6.4 0 Q-7.8 -3.4 -6.6 -6.8 Z';
  s('path', { d: CONE, fill: '#FFF7E8' }, sp.L.f);
  const inCone = s('g', { 'clip-path': P.clip(cp => s('path', { d: CONE }, cp)) }, sp.L.f);
  for (const y of [-5.2, -2.5]) s('path', { d: `M-7 ${y}L7.4 ${f2(-0.8 + y * 0.14)}`, stroke: '#FF5A9D', 'stroke-width': 1.2, opacity: 0.9 }, inCone);
  s('ellipse', { cx: -6.4, cy: -3.4, rx: 1.1, ry: 3.4, fill: '#B65645', stroke: BLUE, 'stroke-width': 0.35 }, sp.L.f);
  s('path', { d: CONE, fill: 'none', stroke: BLUE, 'stroke-width': 0.45, 'stroke-linejoin': 'round' }, sp.L.l);
  return sp;
}
export function pierPic(svg, w, hh) {
  const pw = Math.min(w, hh * 9 / 16), x0 = (w - pw) / 2;
  const wide = x0 > 0.5;
  if (wide) {
    const bgId = `fmPierBg${++UID}`;
    const bgDefs = svg.querySelector(':scope > defs') || s('defs', {}, svg);
    const hY = (hh * SHOT.horizon) / 100;
    const mkGrad = (id, stops) => {
      const gr = s('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 }, bgDefs);
      stops.forEach(([o, c]) => s('stop', { offset: o, 'stop-color': c }, gr));
      return `url(#${id})`;
    };
    const skyFill = mkGrad(`${bgId}s`, [[0, '#DCD8EE'], [0.42, '#F6D2DC'], [0.78, '#FFE0C7'], [1, '#FFF0D2']]);
    const seaFill = mkGrad(`${bgId}w`, [[0, '#F7D9C4'], [0.42, '#C6D3EA'], [1, '#9DB5DC']]);
    s('rect', { width: w, height: f2(hY + 1), fill: skyFill }, svg);
    s('rect', { y: f2(hY), width: w, height: f2(hh - hY + 1), fill: seaFill }, svg);
    s('ellipse', { cx: f2(w / 2), cy: f2(hY), rx: f2(w * 0.55), ry: f2(hh * 0.16), fill: '#FFF5D6', opacity: 0.4 }, svg);
  } else {
    s('rect', { width: w, height: hh, fill: '#F6D2DC' }, svg);
  }
  const pic = s('svg', { x: f2(x0), y: 0, width: f2(pw), height: hh, viewBox: `0 0 ${f2(pw)} ${hh}`, style: 'overflow:hidden' }, svg);
  const u = hh / 100, W = pw / u, small = pw < 160;
  const P = printer(pic, small ? 0.8 : 0.5, small);
  const root = s('g', { transform: `scale(${u.toFixed(5)})` }, pic);
  const grad = (stops, radial) => {
    const id = P.uid(), gr = s(radial ? 'radialGradient' : 'linearGradient', radial ? { id, ...radial } : { id, x1: 0, y1: 0, x2: 0, y2: 1 }, P.defs);
    stops.forEach(([o, c, a = 1]) => s('stop', { offset: o, 'stop-color': c, 'stop-opacity': a }, gr));
    return `url(#${id})`;
  };
  const H = SHOT.horizon, sun = [SHOT.sun[0] * W, H - SHOT.sun[1] * 0.55];
  // ---- the sky, its clouds lit from under, the sun on the horizon in its glow, a headland dark against it
  s('rect', { x: -1, y: -1, width: f2(W + 2), height: H + 2, fill: grad(PIER.sky.map((c, i, a) => [i / (a.length - 1), c])) }, root);
  s('circle', { cx: f2(sun[0]), cy: f2(sun[1]), r: SHOT.sun[2], fill: grad([[0, '#FFF7CF', 0.95], [0.22, PIER.halo, 0.55], [1, '#FF9C6E', 0]], {}) }, root);
  for (const [x, y, l] of [[0.05, 13, 0.55], [0.45, 21, 0.5], [0.12, 31, 0.42], [0.6, 38, 0.3]]) {
    s('rect', { x: f2(x * W), y, width: f2(l * W), height: 2.6, rx: 1.3, fill: PIER.cloud, opacity: 0.85 }, root);
    s('rect', { x: f2(x * W + 1.5), y: y + 1.6, width: f2(l * W - 3), height: 1.2, rx: 0.6, fill: PIER.cloudLit }, root);
  }
  s('circle', { cx: f2(sun[0]), cy: f2(sun[1]), r: SHOT.sun[1], fill: PIER.sun }, root);
  s('path', { d: `M-1 ${H + 0.5}V${H - 2.6}Q${f2(0.12 * W)} ${H - 4.6} ${f2(0.24 * W)} ${H - 2.2}Q${f2(0.3 * W)} ${H - 1.4} ${f2(0.36 * W)} ${H - 0.6}V${H + 0.5}Z`, fill: PIER.land, opacity: 0.85 }, root);
  // ---- the sea: the sky's warmth at the horizon going deep blue toward her, its swell, the sun's path of light
  s('rect', { x: -1, y: H, width: f2(W + 2), height: 101 - H, fill: grad(PIER.sea.map((c, i, a) => [i / (a.length - 1) * 0.6, c])) }, root);
  const R = rng(17);
  let swell = '';
  for (let y = H + 2.2, i = 0; y < 100; y += 1.6 + i * 0.55, i++) for (let x = -2 + R() * 6; x < W; x += 6 + R() * 10) swell += `M${f2(x)} ${f2(y)}h${f2(2 + R() * (2 + i * 0.6))}`;
  s('path', { d: swell, stroke: PIER.seaD, 'stroke-width': 0.45, opacity: 0.45, 'stroke-linecap': 'round', fill: 'none' }, root);
  s('ellipse', { cx: f2(sun[0]), cy: H + 9, rx: 9, ry: 11, fill: grad([[0, PIER.glit, 0.5], [1, PIER.glit, 0]], {}) }, root);
  const glit = s('g', {}, root);
  for (let i = 0; i < 16; i++) {
    const y = H + 0.8 + i * (1.1 + i * 0.09), wv = 1.2 + i * 0.5;
    s('rect', { x: f2(sun[0] - wv / 2 + (R() - 0.5) * (1.5 + i * 0.5)), y: f2(y), width: f2(wv), height: f2(0.5 + i * 0.03), rx: 0.3, fill: PIER.glit }, glit);
  }
  s('rect', { x: -1, y: H - 0.3, width: f2(W + 2), height: 0.7, fill: PIER.glit, opacity: 0.55 }, root);
  const boat = s('g', { transform: `translate(${f2(0.2 * W)} ${H - 0.2})` }, root);
  s('path', { d: 'M-3 0H3L2.1 1.3H-2.1Z', fill: PIER.land }, boat);
  s('path', { d: 'M0 -0.3V-7L3.6 -0.3Z', fill: PIER.land }, boat);
  // ---- the gulls about, the opening's gull out of the sun, the railing, the cone, the one that lands
  const flyers = GULLS.map(() => gullFly(root, 1));
  const comer = gullFly(root, 4);
  const rail = P.layer(root);
  const [pt, pd] = SHOT.plank, [step, pwid, ropeY, sag] = SHOT.posts, top = pt + pd;
  const postXs = [];
  for (let x = 3; x < W + 6; x += step) postXs.push(x);
  for (const x of postXs) P.shape(rail, 'rect', { x: f2(x), y: top, width: pwid, height: 104 - top }, PIER.railD);
  for (const x of postXs) {
    s('rect', { x: f2(x + pwid - 1), y: top, width: 1, height: 104 - top, fill: PIER.lit, opacity: 0.55 }, rail.f);
    if (!small) s('path', { d: `M${f2(x + 1.2)} ${top + 3}V${top + 11}M${f2(x + 2.4)} ${top + 7}V${top + 20}`, stroke: PIER.grain, 'stroke-width': 0.3, opacity: 0.6 }, rail.f);
  }
  let rope = '';
  for (let i = 0; i + 1 < postXs.length; i++) { const a = postXs[i] + pwid, b = postXs[i + 1], m = (a + b) / 2; rope += `M${f2(a)} ${ropeY}Q${f2(m)} ${ropeY + 2 * sag} ${f2(b)} ${ropeY}`; }
  P.line(rail, rope, 1.5, PIER.ropeD);
  s('path', { d: rope, fill: 'none', stroke: PIER.rope, 'stroke-width': 1.1, 'stroke-linecap': 'round' }, rail.l);
  if (!small) s('path', { d: rope, fill: 'none', stroke: PIER.ropeD, 'stroke-width': 1.1, 'stroke-dasharray': '0.5 0.9', opacity: 0.7 }, rail.l);
  for (const x of postXs) s('path', { d: `M${f2(x - 0.2)} ${ropeY - 1.4}l${f2(pwid + 0.4)} 1.2M${f2(x - 0.2)} ${ropeY + 0.2}l${f2(pwid + 0.4)} 1.2`, stroke: PIER.rope, 'stroke-width': 0.9 }, rail.l);
  P.shape(rail, 'rect', { x: -2, y: pt, width: f2(W + 4), height: pd, rx: 0.8 }, PIER.rail);
  s('rect', { x: -2, y: pt, width: f2(W + 4), height: 1, fill: PIER.lit, opacity: 0.85 }, rail.f);
  s('rect', { x: -2, y: top - 1.2, width: f2(W + 4), height: 1.2, fill: PIER.railD, opacity: 0.6 }, rail.f);
  if (!small) {
    let grain = '';
    for (const [y, x, l] of [[pt + 2, 0.06, 0.4], [pt + 3.2, 0.32, 0.5], [pt + 2.6, 0.7, 0.36], [pt + 3.9, 0.02, 0.25]]) grain += `M${f2(x * W)} ${f2(y)}q${f2(l * W * 0.25)} -0.5 ${f2(l * W * 0.5)} 0t${f2(l * W * 0.5)} 0`;
    s('path', { d: grain, stroke: PIER.grain, 'stroke-width': 0.3, fill: 'none', opacity: 0.6 }, rail.f);
    s('ellipse', { cx: f2(0.58 * W), cy: pt + 2.8, rx: 1.3, ry: 0.55, fill: 'none', stroke: PIER.grain, 'stroke-width': 0.3, opacity: 0.6 }, rail.f);
  }
  const coneL = P.layer(root);
  const lost = lyingCone(P, coneL);
  const landL = P.layer(root);
  const lander = gullFront(P, landL);
  const flare = s('g', {}, root);
  const fl = [SHOT.flare.to[0] * W - sun[0], SHOT.flare.to[1] - sun[1]];
  if (!small) for (const [k, r, o] of SHOT.flare.spots) s('circle', { cx: f2(sun[0] + fl[0] * k), cy: f2(sun[1] + fl[1] * k), r, fill: '#FFF2C6', opacity: o }, flare);
  s('rect', { x: -1, y: -1, width: f2(W + 2), height: 102, fill: grad([[0.55, '#2A1F4A', 0], [1, '#2A1F4A', 0.3]], { cx: 0.5, cy: 0.5, r: 0.75 }) }, root);
  if (wide) {
    const sw = Math.max(1, hh * 0.004);
    for (const bx of [x0, x0 + pw]) s('line', { x1: f2(bx), y1: 0, x2: f2(bx), y2: hh, stroke: BLUE, 'stroke-opacity': 0.25, 'stroke-width': f2(sw) }, svg);
  }
  return {
    set(t, bt = t) {
      P.step(bt);
      glit.setAttribute('opacity', f2(0.72 + 0.28 * Math.sin(t * 6)));
      flyers.forEach((gl, i) => {
        const [x0, y0, vx, hz] = GULLS[i], x = (((x0 + vx * t) % 1.2) + 1.2) % 1.2 - 0.1;
        gl.g.setAttribute('transform', `translate(${f2(x * W)} ${f2(y0 * 100 + 1.2 * Math.sin(t * 1.3 + i))}) scale(${vx < 0 ? -1 : 1} 1)`);
        gl.set(Math.sin(t * hz * Math.PI * 2));
      });
      // the opening's gull: out of the sun, growing as it comes at her, gone past the lens by the snatch
      const cq = (t - T.cuts[0]) / (T.bang + 0.06 - T.cuts[0]);
      show(comer.g, cq >= 0 && cq < 1);
      if (cq >= 0 && cq < 1) {
        const e = E.in2(cq);
        comer.g.setAttribute('transform', `translate(${f2(lerp(sun[0], -0.4 * W, e))} ${f2(lerp(sun[1], 62, e))}) scale(${f2(-lerp(0.5, 7, e))} ${f2(lerp(0.5, 7, e))})`);
        comer.set(Math.sin(t * 30));
      }
      // the cone it stole, on the plank from the end of the opening
      lost.set(`translate(${f2(SHOT.cone[0] * W)} ${pt}) rotate(${SHOT.cone[1]}) scale(${SHOT.cone[2]})`, t >= T.cuts[1]);
      // the lander: drops onto the plank on T.phoneUp, wings settling, stares; tilts its head, blinks
      const lq = t - LANDER.at;
      if (lq < -LANDER.drop) lander.set('', false);
      else {
        const fall = lq < 0 ? 1 - E.in2((lq + LANDER.drop) / LANDER.drop) : 0, sq = lq >= 0 ? 1 - ring(t, LANDER.at, 0.22, 0.3, 4) : 1;
        lander.set(`translate(${f2(SHOT.lander[0] * W)} ${f2(pt - 60 * fall)}) scale(${f2(SHOT.lander[1])} ${f2(SHOT.lander[1] * sq)})`);
        const tl = LANDER.tilt.filter(x => t >= x).length, ang = [0, 18, -14, 10];
        const tilt = tl === 0 ? 0 : lerp(ang[tl - 1], ang[tl], spring(t - LANDER.tilt[tl - 1], 0.4, 4));
        lander.head.set(`rotate(${f2(tilt)} 0 -18)`);
        const b = 1 - 0.9 * blinkAt(t, LANDER.blinks);
        lander.eyes.forEach(e => e.setAttribute('transform', `translate(0 -25) scale(1 ${f2(b)}) translate(0 25)`));
      }
    },
  };
}
