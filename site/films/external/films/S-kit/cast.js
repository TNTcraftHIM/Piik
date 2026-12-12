// S-kit · the cast: the product's couch pawns and Piika, one geometry, three drawing styles.
//   flat  (S-a)  flat fills with a flat shade crescent, no outline
//   soft  (S-b)  soft volume: radial light, a specular spot, toy proportions
//   riso  (S-c)  ink fills printed slightly out of register, a marker line that boils
// Geometry follows the brand (docs/standards/visual-language.md "Cast And Objects"): round head, half-oval body,
// two restrained eyes, gold crown for the host, light headphones, small floating round hands, Piika the television
// with antenna, feet and a wink. The head is a little larger than the product's (baby schema, kept restrained).
import { s } from '../../engine/core.js';
import { lerp, clamp } from './kit.js';

let uid = 0;
const id = p => `sk${p}${++uid}`;

// ---------------------------------------------------------------- colour
const hex2 = c => { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const rgb2 = a => '#' + a.map(v => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
/** Mix two hex colours (t = 0 gives a). */
export const mix = (a, b, t) => { const A = hex2(a), B = hex2(b); return rgb2(A.map((v, i) => lerp(v, B[i], t))); };
export const lighten = (c, t) => mix(c, '#ffffff', t);
export const darken = (c, t) => mix(c, '#1a1030', t);

/** The cast colours per style (the product's green / blue / purple / orange, tuned per medium). */
export const CASTC = {
  flat: { tuan: '#3CC47C', yuan: '#3FA9FF', dian: '#A77CF2', cong: '#FF9440' },
  soft: { tuan: '#43C982', yuan: '#4AB0FF', dian: '#AE86F5', cong: '#FF9C4A' },
  // riso: the overprints of three inks (blue × yellow, blue, pink × blue, pink × yellow) — see S-c
  riso: { tuan: '#4FCB7E', yuan: '#5E92F2', dian: '#B57CEB', cong: '#FF8A4C' },
};
export const GOLD = '#FFC93C', GOLD_D = '#D9982B';
const BOIL = 5;  // the riso boil's displacement scale (user units): a line moves up to half of it

// ---------------------------------------------------------------- painting a shape in a style
/**
 * A painter for one style inside one SVG. Owns the shared defs (gradients, clip paths, the boil filter).
 * shape(parent, tag, attrs, colour, opts) draws a filled shape the way the style draws it.
 */
export function painter(svg, style, { ink = '#211A3C', line = '#2F4FA8', reg = [3.5, 2.5], paper = '#FCFCFA' } = {}) {
  let defs = svg.querySelector(':scope > defs');
  if (!defs) defs = s('defs', {}, svg);
  const grads = new Map();
  const softFill = c => {
    if (!grads.has(c)) {
      const gid = id('g');
      const g = s('radialGradient', { id: gid, cx: 0.36, cy: 0.28, r: 0.78, fx: 0.32, fy: 0.24 }, defs);
      s('stop', { offset: 0, 'stop-color': lighten(c, 0.42) }, g);
      s('stop', { offset: 0.5, 'stop-color': c }, g);
      s('stop', { offset: 1, 'stop-color': darken(c, 0.3) }, g);
      grads.set(c, `url(#${gid})`);
    }
    return grads.get(c);
  };
  // a shared boil filter: displacement by turbulence whose seed is stepped by the film (setBoil). Its region is a
  // line's box +-10%: a line whose half width and the boil's reach do not fit in that margin is cut, and a straight
  // line (a box without width or height) is not drawn at all, so fit() gives each such line a region of its own:
  // percentages of its box (they follow a shape that changes, never under the shared 10%), or the box itself in user
  // units when it has no width or height
  let boil = null;
  const lines = [], seeds = [];
  if (style === 'riso') {
    const fid = id('f');
    const f = s('filter', { id: fid, x: '-10%', y: '-10%', width: '120%', height: '120%' }, defs);
    boil = s('feTurbulence', { type: 'fractalNoise', baseFrequency: 0.035, numOctaves: 2, seed: 1, result: 'n' }, f);
    s('feDisplacementMap', { in: 'SourceGraphic', in2: 'n', scale: BOIL, xChannelSelector: 'R', yChannelSelector: 'G' }, f);
    boil.fid = `url(#${fid})`;
    seeds.push(boil);
  }
  const fit = () => {
    // the boxes are read from displayed copies in a sheet that is not seen: a line that is hidden, or in a scene that
    // is not displayed yet, has no box. A line without a box (its shape comes later) keeps the shared region.
    const sheet = s('svg', { width: 1, height: 1 }, document.body);
    sheet.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none';
    const copies = lines.map(el => {
      const copy = sheet.appendChild(el.cloneNode());
      copy.removeAttribute('style');
      copy.removeAttribute('display');
      return copy;
    });
    const boxes = copies.map(copy => copy.getBBox());
    sheet.remove();
    lines.splice(0).forEach((el, k) => {
      const b = boxes[k];
      if (!b.width && !b.height) return;
      const pad = parseFloat(el.getAttribute('stroke-width')) / 2 + BOIL / 2 + 1;
      if (b.width * 0.1 >= pad && b.height * 0.1 >= pad) return;
      const own = { id: id('f') };
      if (b.width < 1 || b.height < 1) {
        Object.assign(own, { filterUnits: 'userSpaceOnUse', x: b.x - pad, y: b.y - pad, width: b.width + 2 * pad, height: b.height + 2 * pad });
      } else {
        const px = Math.max(10, 100 * pad / b.width), py = Math.max(10, 100 * pad / b.height);
        Object.assign(own, { x: `${-px}%`, y: `${-py}%`, width: `${100 + 2 * px}%`, height: `${100 + 2 * py}%` });
      }
      const f = s('filter', own, defs);
      const turbulence = f.appendChild(boil.cloneNode());
      f.appendChild(boil.nextElementSibling.cloneNode());
      seeds.push(turbulence);
      el.setAttribute('filter', `url(#${own.id})`);
    });
  };
  const P = {
    style, ink, line, defs, reg,
    /** Draw a filled shape. opts.shade: flat shade offset [dx, dy] (flat only); opts.lineW: marker width (riso). */
    shape(parent, tag, attrs, colour, opts = {}) {
      const g = s('g', {}, parent);
      if (style === 'flat') {
        if (opts.shade) {
          const cid = id('c');
          const cp = s('clipPath', { id: cid }, defs);
          s(tag, attrs, cp);
          s(tag, { ...attrs, fill: darken(colour, opts.shadeK ?? 0.22) }, g);
          const lit = s(tag, { ...attrs, fill: colour, 'clip-path': `url(#${cid})` }, g);
          lit.setAttribute('transform', `translate(${opts.shade[0]} ${opts.shade[1]})`);
          // the clip must not move with the lit copy: wrap it
          const wrap = s('g', { 'clip-path': `url(#${cid})` }, g);
          wrap.appendChild(lit);
          lit.removeAttribute('clip-path');
        } else s(tag, { ...attrs, fill: colour }, g);
      } else if (style === 'soft') {
        s(tag, { ...attrs, fill: softFill(colour) }, g);
      } else {
        // a paper knockout under the ink, as a printer would: an ink never overprints the shape behind it, only
        // the few pixels the register leaves outside the knockout do
        s(tag, { ...attrs, fill: paper }, g);
        const fill = s(tag, { ...attrs, fill: colour, transform: `translate(${reg[0]} ${reg[1]})` }, g);
        fill.style.mixBlendMode = 'multiply';
        if (opts.lineW !== 0) lines.push(s(tag, { ...attrs, fill: 'none', stroke: line, 'stroke-width': opts.lineW ?? 2.4, 'stroke-linejoin': 'round', filter: boil.fid }, g));
      }
      return g;
    },
    /** A detail line (eyes, mouth, antenna): ink in flat and soft, the marker in riso. */
    stroke(parent, d, w, colour) {
      const el = s('path', { d, fill: 'none', stroke: colour || (style === 'riso' ? line : ink), 'stroke-width': w, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', filter: style === 'riso' ? boil.fid : null }, parent);
      if (style === 'riso') lines.push(el);
      return el;
    },
    dot(parent, attrs, colour) { return s(attrs.rx ? 'ellipse' : 'circle', { ...attrs, fill: colour || (style === 'riso' ? line : ink) }, parent); },
    /** Step the boil (riso): call once per frame with film time; the line redraws 8 times a second. */
    setBoil(t) {
      if (!boil) return;
      if (lines.length) fit();  // the lines drawn since the last frame
      const n = 1 + (Math.floor(t * 8) % 3);
      if (boil.__n !== n) { for (const turbulence of seeds) turbulence.setAttribute('seed', n); boil.__n = n; }
    },
  };
  return P;
}

/**
 * A contact shadow that stays on the ground while its owner hops (soft style): p.gy is the ground's world y;
 * the shadow sits there and shrinks and fades with the height above it. Without p.gy it stays at the feet.
 */
function groundShadow(el, p, kY, cy0, rx0, o0) {
  const h = p.gy == null ? 0 : Math.max(0, p.gy - (p.y || 0));
  const fade = clamp(1 - h / 420);
  el.setAttribute('cy', (cy0 + h / kY).toFixed(2));
  el.setAttribute('rx', (rx0 * (0.55 + 0.45 * fade)).toFixed(2));
  el.setAttribute('opacity', (o0 * fade).toFixed(3));
}

// ---------------------------------------------------------------- the couch pawn
const BODY = 'M-35-7c0-33 12.5-50 35-50s35 17 35 50q0 7-7.5 7h-55Q-35 0-35-7Z';
const HY = -86, HR = 24; // head centre and radius (product: -90, 20; the film's head sits closer and a little bigger)
const CROWN = 'M-14.5-113-19-128-6.5-121.5 0-131 6.5-121.5 19-128 14.5-113Z';
const EYES = ['dot', 'happy', 'closed', 'wide', 'squeeze', 'spark', 'x'];

/**
 * A couch person in a painter's style. Origin: the bottom centre of the body (feet on the seat).
 * set(p): x, y, s, sy (squash; width compensates), lean (deg about the feet), tilt (head deg), hx, hy (head lead and
 * follow), eyes, look [dx, dy], blink, blinkR, mouth (none|smile|o|grin|flat|wavy), mo, blush, hands ({L: [x, y],
 * R: [x, y]} in local units, or null), flip, o, phones (false: the headphones it was built with are off), phonesY
 * (headphones lift), phonesR, crownY, crownR, show.
 */
export function pawn(P, parent, who, { k = 2, crown = false, phones = true, colour } = {}) {
  const c = colour || CASTC[P.style][who];
  const g = s('g', {}, parent);
  const root = s('g', {}, g), squash = s('g', {}, root), lean = s('g', {}, squash);
  const shadowEl = P.style === 'soft' ? s('ellipse', { cx: 0, cy: 2, rx: 38, ry: 7, fill: '#2a1a3a', opacity: 0.16 }, lean) : null;
  P.shape(lean, 'path', { d: BODY }, c, { shade: [-9, -2] });
  const head = s('g', {}, lean);
  P.shape(head, 'circle', { cx: 0, cy: HY, r: HR }, c, { shade: [-6, -4] });
  if (P.style === 'soft') s('ellipse', { cx: -9, cy: HY - 10, rx: 7.5, ry: 4.6, fill: '#fff', opacity: 0.55, transform: `rotate(-28 -9 ${HY - 10})` }, head);
  const blush = s('g', {}, head);
  s('ellipse', { cx: -14, cy: HY + 9, rx: 4.6, ry: 2.6, fill: P.style === 'riso' ? '#FF48B0' : '#FF8FA8', opacity: P.style === 'riso' ? 0.8 : 1 }, blush);
  s('ellipse', { cx: 14, cy: HY + 9, rx: 4.6, ry: 2.6, fill: P.style === 'riso' ? '#FF48B0' : '#FF8FA8', opacity: P.style === 'riso' ? 0.8 : 1 }, blush);
  const face = s('g', {}, head);
  const mkEye = side => {
    const eg = s('g', { transform: `translate(${side * 8.5} ${HY + 2})` }, face);
    const inner = s('g', {}, eg);
    const kk = {};
    kk.dot = P.dot(inner, { cx: 0, cy: 0, rx: 3.1, ry: 3.9 });
    kk.happy = P.stroke(inner, 'M-3.6 1.6Q0-3.6 3.6 1.6', 2.3);
    kk.closed = P.stroke(inner, 'M-3.6-0.8Q0 3 3.6-0.8', 2.3);
    kk.wide = s('g', {}, inner);
    P.dot(kk.wide, { cx: 0, cy: 0, rx: 4.3, ry: 5.2 });
    s('circle', { cx: -1.4 * side, cy: -2, r: 1.5, fill: '#fff' }, kk.wide);
    kk.spark = s('g', {}, inner);
    P.dot(kk.spark, { cx: 0, cy: 0, rx: 4, ry: 4.9 });
    s('circle', { cx: -1.3 * side, cy: -1.8, r: 1.6, fill: '#fff' }, kk.spark);
    s('circle', { cx: 1.3 * side, cy: 1.8, r: 0.8, fill: '#fff' }, kk.spark);
    kk.squeeze = P.stroke(inner, side < 0 ? 'M-3-3.4 2.8 0-3 3.4' : 'M3-3.4-2.8 0 3 3.4', 2.3);
    kk.x = P.stroke(inner, 'M-3-3 3 3M3-3-3 3', 2.1);
    for (const e of EYES) kk[e].style.display = 'none';
    return { inner, kk };
  };
  const EL = mkEye(-1), ER = mkEye(1);
  const mouthG = s('g', { transform: `translate(0 ${HY + 12})` }, face);
  const mSmile = P.stroke(mouthG, 'M-4-0.8Q0 2.8 4-0.8', 2.1);
  const mFlat = P.stroke(mouthG, 'M-3.2 0H3.2', 2.1);
  const mWavy = P.stroke(mouthG, 'M-5 0q1.25-1.6 2.5 0t2.5 0t2.5 0t2.5 0', 1.9);
  const mOpen = s('path', { d: '', fill: P.style === 'riso' ? P.line : P.ink }, mouthG);
  const tongue = s('ellipse', { cx: 0, cy: 2.6, rx: 2.4, ry: 1.3, fill: '#FF7A8C' }, mouthG);
  let crownG = null;
  if (crown) {
    crownG = s('g', {}, head);
    if (P.style === 'riso') {
      s('path', { d: CROWN, fill: '#FFE14D', transform: `translate(${P.reg[0]} ${P.reg[1]})`, style: 'mix-blend-mode:multiply' }, crownG);
      P.stroke(crownG, CROWN, 2.6);
    } else {
      s('path', { d: CROWN, fill: GOLD, stroke: P.style === 'soft' ? 'none' : GOLD_D, 'stroke-width': 2.2, 'stroke-linejoin': 'round' }, crownG);
      if (P.style === 'soft') s('path', { d: 'M-12-116h24', stroke: '#fff4c8', 'stroke-width': 2.4, 'stroke-linecap': 'round', opacity: 0.8 }, crownG);
    }
  }
  let phonesG = null;
  if (phones) {
    phonesG = s('g', {}, head);
    const band = P.style === 'riso' ? P.line : '#2B2840';
    P.stroke(phonesG, `M-25 ${HY + 3}C-25 ${HY - 34} 25 ${HY - 34} 25 ${HY + 3}`, 3.4, band);
    for (const sd of [-1, 1]) {
      if (P.style === 'riso') P.shape(phonesG, 'rect', { x: sd * 25 - 5, y: HY - 6, width: 10, height: 16, rx: 5 }, '#FF48B0', { lineW: 2.6 });
      else s('rect', { x: sd * 25 - 5.5, y: HY - 6, width: 11, height: 17, rx: 5.5, fill: band }, phonesG);
    }
  }
  const hands = {};
  for (const sd of ['L', 'R']) {
    const hg = s('g', {}, root);
    P.shape(hg, 'circle', { cx: 0, cy: 0, r: 8 }, c, { shade: [-2.5, -2], lineW: 2.6 });
    hands[sd] = hg;
  }
  let curE = '', curM = '';
  const set = (p = {}) => {
    const show = p.show ?? true;
    g.style.display = show ? '' : 'none';
    if (!show) return;
    const sc = (p.s ?? 1) * k, flip = p.flip || 1, sy = p.sy ?? 1, sx = Math.pow(sy, -0.65);
    root.setAttribute('transform', `translate(${(p.x || 0).toFixed(1)} ${(p.y || 0).toFixed(1)}) scale(${(sc * flip).toFixed(4)} ${sc.toFixed(4)})`);
    if (p.o !== undefined) g.setAttribute('opacity', clamp(p.o).toFixed(3));
    squash.setAttribute('transform', `scale(${sx.toFixed(4)} ${sy.toFixed(4)})`);
    lean.setAttribute('transform', `rotate(${(p.lean || 0).toFixed(2)})`);
    if (shadowEl) groundShadow(shadowEl, p, sc * sy, 2, 38, 0.16);
    head.setAttribute('transform', `translate(${(p.hx || 0).toFixed(2)} ${(p.hy || 0).toFixed(2)}) rotate(${(p.tilt || 0).toFixed(2)} 0 ${HY})`);
    const e = p.eyes || 'dot';
    if (e !== curE) { for (const E2 of [EL, ER]) for (const q of EYES) E2.kk[q].style.display = q === e ? '' : 'none'; curE = e; }
    const lk = p.look || [0, 0], bl = p.blink || 0, blR = p.blinkR ?? bl;
    EL.inner.setAttribute('transform', `translate(${lk[0].toFixed(2)} ${lk[1].toFixed(2)}) scale(1 ${(1 - bl * 0.9).toFixed(3)})`);
    ER.inner.setAttribute('transform', `translate(${lk[0].toFixed(2)} ${lk[1].toFixed(2)}) scale(1 ${(1 - blR * 0.9).toFixed(3)})`);
    const m = p.mouth || 'smile', mo = p.mo ?? 0.6, key = m + mo.toFixed(2);
    if (key !== curM) {
      mSmile.style.display = m === 'smile' ? '' : 'none';
      mFlat.style.display = m === 'flat' ? '' : 'none';
      mWavy.style.display = m === 'wavy' ? '' : 'none';
      const open = m === 'o' || m === 'grin';
      mOpen.style.display = open ? '' : 'none';
      tongue.style.display = m === 'grin' && mo > 0.4 ? '' : 'none';
      if (m === 'o') { const ry = 1.8 + 3 * mo, rx = 1.8 + 1.6 * mo; mOpen.setAttribute('d', `M${-rx} 0a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`); }
      if (m === 'grin') { const w = 5 + 1.4 * mo, d = 2 + 5.4 * mo; mOpen.setAttribute('d', `M${-w}-1.2H${w}Q${w} ${d - 1.2} 0 ${d - 1.2}Q${-w} ${d - 1.2} ${-w}-1.2Z`); tongue.setAttribute('cy', (0.6 + 3.6 * mo).toFixed(2)); }
      curM = key;
    }
    mouthG.setAttribute('transform', `translate(${(lk[0] * 0.5).toFixed(2)} ${(HY + 12 + lk[1] * 0.3).toFixed(2)})`);
    blush.setAttribute('opacity', (p.blush ?? 0.85).toFixed(2));
    if (crownG) crownG.setAttribute('transform', `translate(0 ${(p.crownY || 0).toFixed(2)}) rotate(${(p.crownR || 0).toFixed(2)} 0 -113)`);
    if (phonesG) {
      phonesG.style.display = p.phones === false ? 'none' : '';
      phonesG.setAttribute('transform', `translate(0 ${(-(p.phonesY || 0)).toFixed(2)}) rotate(${(p.phonesR || 0).toFixed(2)} 0 ${HY})`);
    }
    for (const sd of ['L', 'R']) {
      const hp = p.hands && p.hands[sd];
      hands[sd].style.display = hp ? '' : 'none';
      if (hp) hands[sd].setAttribute('transform', `translate(${hp[0].toFixed(1)} ${hp[1].toFixed(1)}) scale(${(hp[2] ?? 1).toFixed(3)})`);
    }
  };
  set({});
  return { g, set, colour: c };
}

// ---------------------------------------------------------------- Piika, the television
// The product's mark (BrandMark, the K1 Piika, a 32-unit view box) ×10: body 248 × 182, radius 54, stroke 24, the
// eyes big and low (r 18.5 at y 175). Origin: the bottom centre of the feet.
const PB = { x: 36, y: 78, w: 248, h: 182, r: 54 };

/**
 * Piika in a painter's style. set(p): x, y, s, sy, lean, r (whole-body turn), eyes (dot|wink|happy|wide|closed|
 * squeeze), look [dx, dy], blink, mouth (none|smile|o|grin), mo, antenna (deg), spark (0..1), hands ({L, R} as
 * [x, y] in units about the body centre, or null), o.
 */
export function piika(P, parent, { k = 1, body = '#FFF8EC', outline } = {}) {
  const ol = outline || (P.style === 'riso' ? P.line : P.ink);
  const g = s('g', {}, parent);
  const root = s('g', {}, g), squash = s('g', {}, root), lean = s('g', {}, squash);
  const B = s('g', { transform: 'translate(-160 -292)' }, lean);
  const ant = s('g', {}, B);
  const feet = s('g', {}, B);
  let shadowEl = null;
  if (P.style === 'soft') {
    shadowEl = s('ellipse', { cx: 160, cy: 292, rx: 120, ry: 14, fill: '#2a1a3a', opacity: 0.16 }, B);
    for (const [x1, x2] of [[100, 120], [220, 200]]) s('path', { d: `M${x1} 286 L${x2} 252`, stroke: '#E9DCC8', 'stroke-width': 30, 'stroke-linecap': 'round' }, feet);
    s('path', { d: 'M110 40 160 84 210 40', fill: 'none', stroke: '#E9DCC8', 'stroke-width': 18, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, ant);
    s('circle', { cx: 110, cy: 40, r: 15, fill: '#FF5470' }, ant);
    s('circle', { cx: 210, cy: 40, r: 15, fill: '#FF5470' }, ant);
    P.shape(B, 'rect', { x: PB.x - 6, y: PB.y - 4, width: PB.w + 12, height: PB.h + 10, rx: PB.r + 6 }, '#FFF3E2');
    s('rect', { x: 64, y: 102, width: 192, height: 136, rx: 30, fill: '#2E2A4A' }, B);
    s('rect', { x: 64, y: 102, width: 192, height: 136, rx: 30, fill: 'url(#none)', stroke: '#ffffff', 'stroke-opacity': 0.12, 'stroke-width': 4 }, B);
    s('ellipse', { cx: 108, cy: 122, rx: 30, ry: 9, fill: '#fff', opacity: 0.1, transform: 'rotate(-12 108 122)' }, B);
  } else {
    P.stroke(ant, 'M104 36 160 78 216 36', 24, ol);
    P.stroke(feet, 'M98 292l22-32M222 292l-22-32', 24, ol);
    if (P.style === 'riso') {
      s('rect', { x: PB.x, y: PB.y, width: PB.w, height: PB.h, rx: PB.r, fill: '#FFE14D', opacity: 0.0 }, B);
      s('rect', { x: PB.x + 12, y: PB.y + 10, width: PB.w, height: PB.h, rx: PB.r, fill: '#FF48B0', opacity: 0.28, style: 'mix-blend-mode:multiply' }, B);
    }
    s('rect', { x: PB.x, y: PB.y, width: PB.w, height: PB.h, rx: PB.r, fill: body, stroke: ol, 'stroke-width': 24, filter: P.style === 'riso' ? null : null }, B);
    if (P.style === 'riso') P.stroke(B, `M${PB.x + PB.r} ${PB.y}h${PB.w - 2 * PB.r}a${PB.r} ${PB.r} 0 0 1 ${PB.r} ${PB.r}v${PB.h - 2 * PB.r}a${PB.r} ${PB.r} 0 0 1 -${PB.r} ${PB.r}h-${PB.w - 2 * PB.r}a${PB.r} ${PB.r} 0 0 1 -${PB.r} -${PB.r}v-${PB.h - 2 * PB.r}a${PB.r} ${PB.r} 0 0 1 ${PB.r} -${PB.r}Z`, 24, ol);
  }
  const faceInk = P.style === 'soft' ? '#FFF6E6' : ol;
  const face = s('g', {}, B);
  const blush = s('g', {}, face);
  s('ellipse', { cx: 91, cy: 208, rx: 16, ry: 9, fill: P.style === 'riso' ? '#FF48B0' : '#FF8FA8', opacity: P.style === 'soft' ? 0.85 : 0.9 }, blush);
  s('ellipse', { cx: 229, cy: 208, rx: 16, ry: 9, fill: P.style === 'riso' ? '#FF48B0' : '#FF8FA8', opacity: P.style === 'soft' ? 0.85 : 0.9 }, blush);
  // each expression is drawn at the mark's eye size (the open eye r 18.5, the wink the mark's own arc)
  const eye = cx => {
    const eg = s('g', { transform: `translate(${cx} 175)` }, face);
    const inner = s('g', {}, eg);
    const kk = {
      dot: s('circle', { r: 18.5, fill: faceInk }, inner),
      happy: P.stroke(inner, 'M-21 10Q0-18 21 10', 13, faceInk),
      closed: P.stroke(inner, 'M-21-8Q0 18 21-8', 13, faceInk),
      wink: P.stroke(inner, 'M-22 4c13-18.5 35-18.5 48 0', 13, faceInk),
      squeeze: P.stroke(inner, cx < 160 ? 'M-17-18 16 0-17 18' : 'M17-18-16 0 17 18', 13, faceInk),
      wide: s('g', {}, inner),
    };
    s('circle', { r: 24, fill: faceInk }, kk.wide);
    s('circle', { cx: -8, cy: -9, r: 8.5, fill: P.style === 'soft' ? '#2E2A4A' : '#fff' }, kk.wide);
    return { inner, kk };
  };
  const EL = eye(114), ER = eye(206);
  const mouthG = s('g', { transform: 'translate(160 216)' }, face);
  const mSmile = P.stroke(mouthG, 'M-16-3Q0 12 16-3', 9, faceInk);
  const mOpen = s('path', { d: 'M-22-5H22Q22 22 0 22Q-22 22-22-5Z', fill: faceInk }, mouthG);
  const mO = s('ellipse', { cx: 0, cy: 4, rx: 10, ry: 13, fill: faceInk }, mouthG);
  const spark = s('g', {}, root);
  for (const [d, w] of [['m250 -300 9 21 21 9-21 9-9 21-9-21-21-9 21-9 9-21Z', 5], ['m280 -238 5 12 12 5-12 5-5 12-5-12-12-5 12-5 5-12Z', 4]]) {
    s('path', { d, transform: 'translate(-160 0)', fill: P.style === 'riso' ? '#FFE14D' : GOLD, stroke: P.style === 'riso' ? P.line : GOLD_D, 'stroke-width': w, 'stroke-linejoin': 'round' }, spark);
  }
  const hands = {};
  for (const sd of ['L', 'R']) {
    const hg = s('g', {}, root);
    if (P.style === 'soft') P.shape(hg, 'circle', { cx: 0, cy: 0, r: 22 }, '#FFF3E2');
    else if (P.style === 'riso') { s('circle', { r: 20, fill: body, stroke: ol, 'stroke-width': 9 }, hg); }
    else s('circle', { r: 20, fill: ol }, hg);
    hands[sd] = hg;
  }
  const kinds = ['dot', 'happy', 'closed', 'wink', 'squeeze', 'wide'];
  let cur = '';
  const set = (p = {}) => {
    const show = p.show ?? true;
    g.style.display = show ? '' : 'none';
    if (!show) return;
    const sc = (p.s ?? 1) * k, sy = p.sy ?? 1, sx = Math.pow(sy, -0.65);
    root.setAttribute('transform', `translate(${(p.x || 0).toFixed(1)} ${(p.y || 0).toFixed(1)}) rotate(${(p.r || 0).toFixed(2)}) scale(${sc.toFixed(4)})`);
    if (p.o !== undefined) g.setAttribute('opacity', clamp(p.o).toFixed(3));
    squash.setAttribute('transform', `scale(${sx.toFixed(4)} ${sy.toFixed(4)})`);
    lean.setAttribute('transform', `rotate(${(p.lean || 0).toFixed(2)})`);
    if (shadowEl) groundShadow(shadowEl, p, sc * sy, 292, 120, 0.16);
    ant.setAttribute('transform', `rotate(${(p.antenna || 0).toFixed(2)} 160 ${P.style === 'soft' ? 84 : 78})`);
    const e = p.eyes || 'dot';
    if (e !== cur) {
      EL.kk.dot.style.display = 'none';
      for (const [E2, isR] of [[EL, false], [ER, true]]) {
        const want = e === 'wink' ? (isR ? 'wink' : 'dot') : e;
        for (const q of kinds) E2.kk[q].style.display = q === want ? '' : 'none';
      }
      cur = e;
    }
    const lk = p.look || [0, 0], bl = 1 - (p.blink || 0) * 0.9;
    EL.inner.setAttribute('transform', `translate(${lk[0]} ${lk[1]}) scale(1 ${bl.toFixed(3)})`);
    ER.inner.setAttribute('transform', `translate(${lk[0]} ${lk[1]}) scale(1 ${bl.toFixed(3)})`);
    const m = p.mouth || 'smile';
    mSmile.style.display = m === 'smile' ? '' : 'none';
    mOpen.style.display = m === 'grin' ? '' : 'none';
    mO.style.display = m === 'o' ? '' : 'none';
    mouthG.setAttribute('transform', `translate(${160 + lk[0] * 0.6} ${216 + lk[1] * 0.4}) scale(${(p.mo ?? 1).toFixed(3)})`);
    blush.setAttribute('opacity', (p.blush ?? 0.9).toFixed(2));
    const spv = p.spark || 0;
    spark.style.display = spv > 0.01 ? '' : 'none';
    if (spv > 0.01) spark.setAttribute('transform', `translate(118 -238) scale(${(0.4 + 0.6 * spv).toFixed(3)}) translate(-118 238)`);
    for (const sd of ['L', 'R']) {
      const hp = p.hands && p.hands[sd];
      hands[sd].style.display = hp ? '' : 'none';
      if (hp) hands[sd].setAttribute('transform', `translate(${hp[0].toFixed(1)} ${(hp[1] - 170).toFixed(1)}) scale(${(hp[2] ?? 1).toFixed(3)})`);
    }
  };
  set({});
  return { g, set };
}

// ---------------------------------------------------------------- the couch (the product's warm orange couch)
/** The big couch in a painter's style: back, seat, arms and legs. Pawns sit with their feet on y = seatY. */
export function couch(P, parent, { x0, x1, seatY, c = '#F2A04B', cD = '#D9822F', legs = '#2B2840' }) {
  const g = s('g', {}, parent);
  for (const x of [x0 + 70, x1 - 70]) s('rect', { x: x - 9, y: seatY + 50, width: 18, height: 34, rx: 6, fill: P.style === 'riso' ? P.line : legs }, g);
  P.shape(g, 'rect', { x: x0 + 56, y: seatY - 128, width: x1 - x0 - 112, height: 150, rx: 54 }, cD, { shade: [0, -10], shadeK: 0.12 });
  P.shape(g, 'rect', { x: x0 + 24, y: seatY - 12, width: x1 - x0 - 48, height: 70, rx: 28 }, c, { shade: [0, -8], shadeK: 0.16 });
  const n = 4, w = (x1 - x0 - 48 - 192) / n;
  for (let i = 1; i < n; i++) s('rect', { x: x0 + 120 + i * w - 2, y: seatY - 4, width: 4, height: 44, rx: 2, fill: darken(c, 0.14), opacity: P.style === 'riso' ? 0 : 0.8 }, g);
  for (const x of [x0, x1 - 96]) P.shape(g, 'rect', { x, y: seatY - 92, width: 96, height: 156, rx: 44 }, cD, { shade: [x === x0 ? 8 : -8, -8], shadeK: 0.14 });
  return g;
}
