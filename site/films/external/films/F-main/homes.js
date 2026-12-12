// F-main · each person's own home, one drawing for the opening's cards, the delay beat's four panels, the help
// split and the poster's corners: 阿团's desk, 阿点's room, 小圆's bed, 大聪明's beanbag. Drawn in the print style
// (pale ink walls, ink-filled props with the boiling marker line); the person sits behind their own screen, which
// faces the viewer, and the screen is an <svg> the film fills (the game, a browser page, the room).
// Design space: 440 wide, y = 0 on the floor line, the wall above (to -480), the floor below (to +140).
import { s } from '../../engine/core.js';
import { pawn } from '../S-kit/cast.js';
import { BLUE, PINK, YEL, PAPER } from './look.js';

const WALL = { tuan: '#DDF3E4', dian: '#EDE3FF', yuan: '#DCEBFF', cong: '#FFE6D2' };
const FLOOR = { tuan: '#F3D9A8', dian: '#E9D6F2', yuan: '#C9DAF5', cong: '#F7C9A4' };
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
    // a window with the moon, the bed; she sits up against the pillow with the blanket over her
    Pt.shape(props, 'rect', { x: 290, y: -380, width: 120, height: 130, rx: 8 }, '#9CC3F5', { lineW: 3 });
    s('circle', { cx: 370, cy: -340, r: 22, fill: YEL }, props);
    s('circle', { cx: 380, cy: -348, r: 18, fill: '#9CC3F5' }, props);
    Pt.shape(props, 'rect', { x: 30, y: -230, width: 380, height: 240, rx: 40 }, '#F6C177', { lineW: 3 });
    Pt.shape(props, 'rect', { x: 64, y: -150, width: 130, height: 70, rx: 30 }, PAPER, { lineW: 3 });
    base = [220, 30];
    Pt.shape(front, 'path', { d: 'M10 -40Q220 -70 430 -40V110H10Z' }, PINK, { lineW: 3 });
    for (let i = 0; i < 6; i++) s('circle', { cx: 50 + i * 66, cy: 20 + (i % 2) * 34, r: 9, fill: PAPER, opacity: 0.8 }, front);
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
