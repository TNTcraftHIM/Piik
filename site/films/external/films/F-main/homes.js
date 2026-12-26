// F-main · each person's own home, one drawing for the link row's cards and the watch row's four panels: 阿团's desk,
// 阿点's room, 小圆 on a bench at the pier (pier.js), 大聪明's beanbag. Drawn in the print style
// (pale ink walls, ink-filled props with the boiling marker line); the person sits behind their own screen, which
// faces the viewer, and the screen is an <svg> the film fills (the game, a browser page, the room).
// Design space: 440 wide, y = 0 on the floor line, the wall above (to -480), the floor below (to +140).
import { s } from '../../engine/core.js';
import { pawn } from '../S-kit/cast.js';
import { BLUE, PINK, YEL, PAPER } from './look.js';
import { PIER } from './pics.js';

const WALL = { tuan: '#DDF3E4', dian: '#EDE3FF', yuan: PIER.sky[1], cong: '#FFE6D2' };
const FLOOR = { tuan: '#F3D9A8', dian: '#E9D6F2', yuan: '#E7B07A', cong: '#F7C9A4' };
/** Her bench at the pier, and the fries beside her that the gull on the railing has its eye on. */
const BENCH = '#E0915A', FRY = '#FFD23F';
let seaUid = 0;
export const HOME_W = 440;
const K = 1.5; // pawn scale in a home (rig units to design px)

/** A laptop, phone or tablet drawn in the print style, its screen a nested <svg> of sw × sh in design px. */
export function device(Pt, g, kind, x, yBase, w) {
  const d = s('g', { transform: `translate(${x} ${yBase})` }, g);
  let sx, sy, sw, sh;
  if (kind === 'laptop') {
    sw = w * 0.84; sh = sw * 0.625;
    const lidW = sw + 16, lidH = sh + 16;
    Pt.shape(d, 'rect', { x: -lidW / 2, y: -lidH - 14, width: lidW, height: lidH, rx: 10 }, BLUE, { lineW: 3 });
    Pt.shape(d, 'path', { d: `M${-w / 2} -14H${w / 2}l8 14H${-w / 2 - 8}Z` }, '#C5CEEA', { lineW: 3 });
    sx = -sw / 2; sy = -lidH - 6;
  } else if (kind === 'phone') {
    const hh = w * 2.05;
    Pt.shape(d, 'rect', { x: -w / 2, y: -hh, width: w, height: hh, rx: w * 0.16 }, BLUE, { lineW: 3 });
    sw = w * 0.86; sh = hh - w * 0.2; sx = -sw / 2; sy = -hh + w * 0.1;
  } else if (kind === 'phoneL') {
    // a phone turned on its side to watch: w is its long side
    const hh = w * 0.49;
    Pt.shape(d, 'rect', { x: -w / 2, y: -hh, width: w, height: hh, rx: hh * 0.16 }, BLUE, { lineW: 3 });
    sw = w - hh * 0.2; sh = hh * 0.86; sx = -sw / 2; sy = -hh + hh * 0.07;
  } else {
    const hh = w * 0.74;
    Pt.shape(d, 'rect', { x: -w / 2, y: -hh, width: w, height: hh, rx: w * 0.07 }, BLUE, { lineW: 3 });
    sw = w * 0.9; sh = hh - w * 0.1; sx = -sw / 2; sy = -hh + w * 0.05;
  }
  const screen = s('svg', { x: sx, y: sy, width: sw, height: sh, viewBox: `0 0 ${sw} ${sh}`, preserveAspectRatio: 'none', style: 'overflow:hidden' }, d);
  s('rect', { width: sw, height: sh, fill: '#FFFFFF' }, screen);
  return { g: d, screen, sw, sh, sx: x + sx, sy: yBase + sy };
}

/**
 * Draw `who`'s home into the svg group g with the painter Pt. Returns { pawn, base: [x, y] of the pawn's feet,
 * dev: {screen, sw, sh}, front } where front is a group drawn over the person (the desk, the blanket, the beanbag lip).
 */
export function home(Pt, g, who, { person = true, landscape = false, phones = who === 'tuan' || who === 'cong' } = {}) {
  const bg = s('g', {}, g);
  s('rect', { x: 0, y: -480, width: HOME_W, height: 480, fill: WALL[who] }, bg);
  s('rect', { x: 0, y: 0, width: HOME_W, height: 140, fill: FLOOR[who] }, bg);
  s('path', { d: 'M0 0H440', stroke: BLUE, 'stroke-width': 3 }, bg);
  const props = s('g', {}, g);
  const mid = s('g', {}, g);
  const front = s('g', {}, g);
  let base, dev;
  if (who === 'tuan' || who === 'dian') {
    if (who === 'tuan') {
      // a lamp, a mug and a starry poster
      Pt.shape(props, 'rect', { x: 290, y: -360, width: 110, height: 140, rx: 6 }, YEL, { lineW: 3 });
      Pt.stroke(props, 'M345 -318l8 18 20 3-15 13 4 20-17-10-17 10 4-20-15-13 20-3Z', 3);
      Pt.shape(props, 'rect', { x: 340, y: -60, width: 34, height: 44, rx: 6 }, PINK, { lineW: 3 });
    } else {
      // a bookshelf and a plant
      Pt.shape(props, 'rect', { x: 18, y: -330, width: 120, height: 320, rx: 6 }, '#D9C3F5', { lineW: 3 });
      for (let r = 0; r < 3; r++) for (let b = 0; b < 4; b++) s('rect', { x: 30 + b * 26, y: -310 + r * 100, width: 18, height: 70 + (b % 2) * 8, rx: 3, fill: [PINK, YEL, BLUE, '#4FCB7E'][(b + r) % 4], opacity: 0.85 }, props);
      Pt.shape(props, 'path', { d: 'M372 0l-10-46h56l-10 46Z' }, PINK, { lineW: 3 });
      Pt.shape(props, 'path', { d: 'M390 -46c-30-30-20-70 0-90c20 20 30 60 0 90Z' }, '#4FCB7E', { lineW: 3 });
    }
    // the desk or table and the laptop on it; the person's head above the lid
    if (who === 'tuan') {
      Pt.stroke(props, 'M70 -150v140', 5);
      Pt.shape(props, 'path', { d: 'M40 -150l30-60 30 60Z' }, YEL, { lineW: 3 });
    }
    base = [220, -77];
    dev = device(Pt, front, 'laptop', 220, -10, 240);
    Pt.shape(front, 'rect', { x: 20, y: -14, width: 400, height: 26, rx: 8 }, who === 'tuan' ? '#F5A66B' : '#C9A2F2', { lineW: 3 });
    Pt.stroke(front, 'M60 12v120M380 12v120', 6);
  } else if (who === 'yuan') {
    // the pier at golden hour: the low sun, the sea, the railing; she sits on a bench with her phone, a cone of fries
    // beside her and a gull on the railing over it, staring
    s('circle', { cx: 360, cy: -250, r: 52, fill: PIER.halo, opacity: 0.5 }, props);
    s('circle', { cx: 360, cy: -250, r: 34, fill: PIER.sun }, props);
    const seaId = `fmHomeSea${++seaUid}`;
    const seaGr = s('linearGradient', { id: seaId, x1: 0, y1: 0, x2: 0, y2: 1 }, s('defs', {}, props));
    PIER.sea.forEach((c, i, a) => s('stop', { offset: (i / (a.length - 1)) * 0.7, 'stop-color': c }, seaGr));
    s('rect', { x: 0, y: -190, width: HOME_W, height: 190, fill: `url(#${seaId})` }, props);
    for (let i = 0; i < 4; i++) s('rect', { x: 0, y: -172 + i * 40, width: HOME_W, height: 5, fill: PIER.seaD, opacity: 0.55 }, props);
    for (let x = 14; x < HOME_W; x += 84) Pt.shape(props, 'rect', { x, y: -116, width: 16, height: 116 }, PIER.railD, { lineW: 3 });
    Pt.shape(props, 'rect', { x: -10, y: -124, width: HOME_W + 20, height: 16, rx: 5 }, PIER.rail, { lineW: 3 });
    Pt.shape(props, 'rect', { x: -10, y: -70, width: HOME_W + 20, height: 12, rx: 5 }, PIER.rail, { lineW: 3 });
    // the gull on the railing, side on, looking down at the fries
    Pt.shape(props, 'path', { d: 'M332 -138L352 -146L350 -132Z' }, PIER.wing, { lineW: 2.4 });
    Pt.shape(props, 'ellipse', { cx: 318, cy: -138, rx: 19, ry: 11 }, PIER.gull, { lineW: 2.4 });
    Pt.shape(props, 'path', { d: 'M312 -140Q326 -134 340 -138L326 -144Z' }, PIER.wing, { lineW: 2.4 });
    Pt.shape(props, 'circle', { cx: 302, cy: -152, r: 9 }, PIER.gull, { lineW: 2.4 });
    Pt.shape(props, 'path', { d: 'M294 -152L280 -146L294 -147Z' }, PIER.beak, { lineW: 2 });
    s('circle', { cx: 299, cy: -154, r: 2, fill: PIER.tip }, props);
    s('path', { d: 'M314 -128v5M322 -128v5', stroke: '#FF8FA3', 'stroke-width': 2.4, 'stroke-linecap': 'round' }, props);
    // the bench's back behind her
    for (const y of [-96, -60]) Pt.shape(props, 'rect', { x: 40, y, width: 360, height: 22, rx: 6 }, BENCH, { lineW: 3 });
    base = [220, 30];
    // the bench's seat in front of her, its legs; the golden fry carton on it
    Pt.shape(front, 'rect', { x: 30, y: 8, width: 380, height: 26, rx: 8 }, BENCH, { lineW: 3 });
    Pt.stroke(front, 'M60 34v100M380 34v100', 6);
    s('path', { d: 'M309 -15 Q326 -20 343 -15 L340 -4 H312 Z', fill: '#B65645', stroke: BLUE, 'stroke-width': 2.2, 'stroke-linejoin': 'round' }, front);
    for (const [dx, h, r, b, sh] of [[-10, 22, -12, '#F2AE2E', '#D9821E'], [-3, 27, -4, '#FFD34D', '#E39323'], [4, 26, 5, '#FFD34D', '#E39323'], [11, 21, 13, '#F2AE2E', '#D9821E']]) {
      const fg = s('g', { transform: `translate(${326 + dx} -8) rotate(${r})` }, front);
      s('rect', { x: -3.2, y: -h, width: 6.4, height: h, rx: 1.5, fill: b }, fg);
      s('rect', { x: 0.4, y: -h + 1, width: 2.4, height: h - 2, rx: 1, fill: sh }, fg);
      s('rect', { x: -2.1, y: -h + 2, width: 1.5, height: h * 0.65, rx: 0.7, fill: '#FFF4B8', opacity: 0.72 }, fg);
      s('rect', { x: -3.2, y: -h, width: 6.4, height: h, rx: 1.5, fill: 'none', stroke: BLUE, 'stroke-width': 2 }, fg);
    }
    s('path', { d: 'M308 -13 Q326 -7 344 -13 L334 10 Q326 12 318 10 Z', fill: '#FFF7E8', stroke: BLUE, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }, front);
    for (const dx of [-8, 3]) s('path', { d: `M${326 + dx} -11h5l${dx < 0 ? 1 : -1} 21h-4Z`, fill: '#FF5A9D', opacity: 0.9 }, front);
    s('path', { d: 'M308 -13 Q326 -7 344 -13 L334 10 Q326 12 318 10 Z', fill: 'none', stroke: BLUE, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }, front);
    dev = landscape ? device(Pt, front, 'phoneL', 220, 64, 176) : device(Pt, front, 'phone', 220, 70, 66);
  } else {
    // a floor lamp and the big beanbag; he sinks in with the tablet on his tummy
    Pt.stroke(props, 'M392 0v-300', 5);
    Pt.shape(props, 'path', { d: 'M352 -300l40-64 40 64Z' }, YEL, { lineW: 3 });
    Pt.shape(props, 'path', { d: 'M40 40C20 -120 120 -230 220 -230S420 -120 400 40Z' }, '#FFD23F', { lineW: 3 });
    base = [220, 20];
    Pt.shape(front, 'path', { d: 'M30 30C80 -20 360 -20 410 30C420 90 30 90 30 30Z' }, '#F2B705', { lineW: 3 });
    dev = device(Pt, front, 'tablet', 220, 76, 190);
  }
  const pw = person ? pawn(Pt, mid, who, { k: K, crown: who === 'tuan', phones }) : null;
  if (pw) pw.set({ x: base[0], y: base[1] });
  return { pawn: pw, base, dev, props, front, bg };
}
export { K as HOME_K };
