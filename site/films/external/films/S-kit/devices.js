// S-kit · generic devices (no maker's mark, no recognisable model): a laptop, a phone, a tablet. Each is an HTML
// box with its body drawn in SVG and a screen box the film fills (a browser page, the phone page, a picture).
// `look` gives the body colours per style: { body, bezel, deck, shade } and an optional painter-free outline.
import { h, s } from '../../engine/core.js';

const DEF = { body: '#2B2F3A', bezel: '#14161C', deck: '#C9CFD9', deckD: '#AEB6C3', outline: null, ow: 0 };

function frame(parent, w, hh) {
  const el = h('div', { class: 'abs' }, parent);
  Object.assign(el.style, { width: w + 'px', height: hh + 'px', transformOrigin: '50% 100%' });
  const svg = s('svg', { width: w, height: hh, viewBox: `0 0 ${w} ${hh}`, style: 'position:absolute;left:0;top:0;overflow:visible' }, el);
  return { el, svg };
}
function screenBox(el, x, y, w, hh, r) {
  const sc = h('div', { class: 'abs' }, el);
  Object.assign(sc.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: hh + 'px', overflow: 'hidden', borderRadius: r + 'px', background: '#fff' });
  return sc;
}

/** A laptop w px wide (screen 16:10 above a deck). Origin of transforms: bottom centre. */
export function laptop(parent, w = 520, look = {}) {
  const L = { ...DEF, ...look };
  const sw = w * 0.84, sh = sw * 0.625, b = w * 0.022, lidW = sw + 2 * b, lidH = sh + 2 * b + w * 0.012;
  const hh = lidH + w * 0.06;
  const { el, svg } = frame(parent, w, hh);
  const lx = (w - lidW) / 2;
  s('rect', { x: lx, y: 0, width: lidW, height: lidH, rx: w * 0.03, fill: L.bezel, stroke: L.outline, 'stroke-width': L.ow }, svg);
  s('path', { d: `M${w * 0.02} ${lidH}H${w * 0.98}L${w} ${lidH + w * 0.04}Q${w} ${hh} ${w * 0.97} ${hh}H${w * 0.03}Q0 ${hh} 0 ${lidH + w * 0.04}Z`, fill: L.deck, stroke: L.outline, 'stroke-width': L.ow }, svg);
  s('rect', { x: w * 0.42, y: lidH, width: w * 0.16, height: w * 0.014, rx: w * 0.007, fill: L.deckD }, svg);
  const screen = screenBox(el, lx + b, b, sw, sh, w * 0.008);
  return { el, screen, sw, sh, w, h: hh };
}

/** A phone w px wide (portrait 9:19.5), thin bezel, a small round camera dot. */
export function phone(parent, w = 240, look = {}) {
  const L = { ...DEF, ...look };
  const hh = w * 2.05, b = w * 0.045, r = w * 0.16;
  const { el, svg } = frame(parent, w, hh);
  s('rect', { x: 0, y: 0, width: w, height: hh, rx: r, fill: L.bezel, stroke: L.outline, 'stroke-width': L.ow }, svg);
  const sw = w - 2 * b, sh = hh - 2 * b;
  const screen = screenBox(el, b, b, sw, sh, r - b);
  const cam = s('svg', { width: w, height: hh, viewBox: `0 0 ${w} ${hh}`, style: 'position:absolute;left:0;top:0;overflow:visible;pointer-events:none' }, el);
  s('circle', { cx: w / 2, cy: b + w * 0.06, r: w * 0.028, fill: '#0B0C10' }, cam);
  return { el, screen, sw, sh, w, h: hh };
}

/** A tablet w px wide (landscape 4:3), even bezel. */
export function tablet(parent, w = 460, look = {}) {
  const L = { ...DEF, ...look };
  const hh = w * 0.75, b = w * 0.04, r = w * 0.06;
  const { el, svg } = frame(parent, w, hh);
  s('rect', { x: 0, y: 0, width: w, height: hh, rx: r, fill: L.bezel, stroke: L.outline, 'stroke-width': L.ow }, svg);
  const screen = screenBox(el, b, b, w - 2 * b, hh - 2 * b, r - b);
  return { el, screen, sw: w - 2 * b, sh: hh - 2 * b, w, h: hh };
}
