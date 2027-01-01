// F-main · style C, 印刷涂鸦 (Riso Doodles), as films/S-c draws it: white paper, a blue ink and a fluorescent pink
// with a yellow, each laid a few pixels off register; the cast in ink fills with a blue marker line that boils; the
// room page taped onto the paper; marker doodles that draw themselves on the beat; oblique display type. Copied from
// S-c/film.js and changed here (S-c keeps rendering as it does); unlike S-c the motion runs at 60 frames.
import { h, s } from '../../engine/core.js';
import { clamp, rng, lerp, E } from '../S-kit/kit.js';
import { turbulence, fractal } from '../S-kit/boil.js';

export const PAPER = '#FCFCFA', BLUE = '#2D4FB0', PINK = '#FF4FA8', YEL = '#FFE14D';
export const MIS = 'rgba(255,79,168,.92)'; // the pink plate, off register
export const F = { say: '"SC Say", "SC Sans", sans-serif', ui: '"SC Sans", sans-serif', brand: '"SC Brand", "SC Sans", sans-serif' };
export const SAY = { x: 76, y: 50, size: 124, gap: 140 };
/**
 * A said row's slab (SAYLOOK): how far it reaches past the row's words on the left and on the right (px at the line's
 * size), its pink plate's offset, and its pop as the row lands (over its own scale, about its left end).
 */
const SLAB = { left: 20, right: 30, plate: [9, 8], pop: 0.08 };
/**
 * The list's sum lands big: k times its size about the line's corner, standing `hold` seconds (or the line's own
 * `hold`), then settling into its box over `settle` (main.js).
 */
export const BIG = { k: 1.6, hold: 0.6, settle: 0.35 };
/**
 * The right edge on the frame of a said row whose words are w px wide, at scale k about the line's corner: its slab's,
 * popped, with the plate.
 */
export const sayRight = (w, k = 1) => SAY.x + k * ((SLAB.left + w + SLAB.right + SLAB.plate[0]) * (1 + SLAB.pop) - SLAB.left);
export const PAINTER = { ink: BLUE, line: BLUE, reg: [4, 3] };
export const SPARKS = [PINK, YEL, BLUE];
export const COUCH_C = { c: '#FA9A52', cD: '#F27B47' };

/** A full-frame svg. */
export const frameSvg = (parent, style = '') => s('svg', { width: 1920, height: 1080, viewBox: '0 0 1920 1080', style: `position:absolute;left:0;top:0;overflow:visible;${style}` }, parent);

/** An organic round blob (the printed ink fields), the same for a seed. */
export function blobPath(cx, cy, r, seed, n = 9) {
  const R = rng(seed);
  const pts = Array.from({ length: n }, (_, i) => { const a = (i / n) * Math.PI * 2, rr = r * (0.92 + 0.14 * R()); return [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]; });
  let d = `M${((pts[0][0] + pts[n - 1][0]) / 2).toFixed(1)} ${((pts[0][1] + pts[n - 1][1]) / 2).toFixed(1)}`;
  for (let i = 0; i < n; i++) { const p = pts[i], q = pts[(i + 1) % n]; d += `Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${((p[0] + q[0]) / 2).toFixed(1)} ${((p[1] + q[1]) / 2).toFixed(1)}`; }
  return d + 'Z';
}

/** The printed star field behind a big hit (n points, its inner corners a little uneven). */
export function starPath(cx, cy, r, n = 16) {
  let d = '';
  for (let i = 0; i < n * 2; i++) {
    const a = (i / (n * 2)) * Math.PI * 2, rr = i % 2 ? r * (0.62 + 0.08 * Math.sin(i * 7)) : r;
    d += `${i ? 'L' : 'M'}${(cx + Math.cos(a) * rr).toFixed(2)} ${(cy + Math.sin(a) * rr).toFixed(2)}`;
  }
  return d + 'Z';
}

/** A marker line drawn on with dashoffset: draw(t, t0, d, t1) shows it drawn from t0 over d, gone at t1. */
export function marker(svg, d, { w = 7, col = BLUE } = {}) {
  const el = s('path', { d, fill: 'none', stroke: col, 'stroke-width': w, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', pathLength: 1 }, svg);
  el.setAttribute('stroke-dasharray', '1 1');
  return {
    el,
    draw(t, t0, dur, t1 = 1e9) {
      const on = t >= t0 && t < t1;
      el.style.display = on ? '' : 'none';
      if (on) el.setAttribute('stroke-dashoffset', (1 - clamp((t - t0) / dur)).toFixed(3));
    },
  };
}

/** A printed paper label (paper or yellow with its pink plate), as the said lines wear. */
export function labelBox(el, { bg = PAPER, pad = '4px 20px 16px' } = {}) {
  Object.assign(el.style, { background: bg, padding: pad, borderRadius: '4px 10px 6px 12px', boxShadow: `7px 6px 0 ${MIS}` });
}

// ---------------------------------------------------------------- impacts at 60 frames
/**
 * How long an impact's kick lasts. On twos a pop was one drawing (1/12 s) at full size and then gone; at 60 frames
 * it decays over POP seconds instead, so it still reads as a hit and never as a held frame.
 */
export const POP = 0.16;
/** 1 at the hit t0, falling to 0 over POP (0 before the hit). */
export const popK = (t, t0) => (t < t0 ? 0 : 1 - E.out2(clamp((t - t0) / POP)));
/** A stamp's scale and tilt q seconds after it lands: overshoots, dips below, settles, all within 2 × POP. */
export const stampK = q => (q < 0 ? 0 : q < POP ? lerp(1.35, 0.94, E.out2(q / POP)) : lerp(0.94, 1, E.io2(clamp((q - POP) / POP))));
const stampTilt = q => (q < 0 ? 0 : 1 - E.io2(clamp(q / (2 * POP))));

// ---------------------------------------------------------------- the said lines (stamped, on printed labels)
/** The rhythm of the stamping: a stamp every twelfth of a second. */
const CHAR_STEP = 1 / 12;
/** A stepped row moves on to its next group after a list separator (Chinese 、 and ，, the English comma). */
const LIST_SEP = /[、，,]$/;
export const SAYLOOK = {
  slab(row, li) {
    const sl = h('div', { class: 'abs' }, row);
    Object.assign(sl.style, { left: `${-SLAB.left}px`, right: `${-SLAB.right}px`, top: '6%', bottom: '0%', background: li ? YEL : PAPER, transformOrigin: '0 50%', boxShadow: `${SLAB.plate[0]}px ${SLAB.plate[1]}px 0 ${MIS}`, borderRadius: '4px 10px 6px 12px' });
    sl.rot = li ? 1.4 : -1.6;
    return sl;
  },
  styleRow(row, size = SAY.size) {
    Object.assign(row.style, { font: `400 ${size}px ${F.say}`, lineHeight: '1.06', color: BLUE, letterSpacing: '0.01em', textShadow: `6px 5px 0 ${MIS}` });
  },
  /**
   * Fills `row` with its stamps and gives each one's offset (s) from the row's time. Chinese stamps two characters at
   * a time; a language that puts spaces between its words stamps one word at a time, the word with its punctuation,
   * so a row of three words takes as long as a row of six characters. `groups` (offsets from the row's time) steps the
   * row: after each list separator its stamping goes on from the next group's time.
   */
  stamps(row, txt, lang, groups) {
    const byWord = lang !== 'zh', per = byWord ? 1 : 2;
    const spans = [], offs = [];
    let g = 0, k0 = 0;
    (byWord ? txt.split(/ +/) : [...txt]).forEach((unit, k) => {
      // (the space between two words stays plain text: inside a stamp of its own it would collapse to nothing)
      if (byWord && k) row.append(' ');
      if (!byWord && unit === ' ') { row.append(' '); k0 += 1; return; }
      const sp = h('span', { text: unit }, row);
      Object.assign(sp.style, { display: 'inline-block', transformOrigin: '50% 80%', position: 'relative' });
      spans.push(sp);
      offs.push((groups ? groups[g] : 0) + Math.floor((k - k0) / per) * CHAR_STEP);
      if (groups && LIST_SEP.test(unit)) { g = Math.min(g + 1, groups.length - 1); k0 = k + 1; }
    });
    return { spans, offs };
  },
  /** Stamp a row: each stamp at its offset from the row's time, landing big and tilted, the tilt alternating. */
  animRow(slab, { spans, offs }, lt, outK) {
    if (slab) { slab.style.transform = `rotate(${slab.rot}deg) scale(${(1 + SLAB.pop * popK(lt, 0)).toFixed(3)})`; slab.style.opacity = (1 - outK).toFixed(3); }
    spans.forEach((c, k) => {
      const q = lt - offs[k];
      if (q < 0 || outK >= 1) { c.style.opacity = '0'; return; }
      c.style.opacity = (1 - outK).toFixed(3);
      c.style.transform = `scale(${stampK(q).toFixed(3)}) rotate(${((k % 2 ? 6 : -6) * stampTilt(q)).toFixed(2)}deg)`;
    });
  },
};
export const SMALLLOOK = {
  style(el) {
    Object.assign(el.style, { left: '70px', font: `400 60px ${F.say}`, color: BLUE, whiteSpace: 'nowrap', transformOrigin: '0 50%', textDecoration: `underline wavy ${PINK} 6px`, textUnderlineOffset: '14px' });
    labelBox(el);
  },
  anim(el, lt, outK) {
    el.style.transform = `rotate(-1.2deg) scale(${(1 + 0.2 * popK(lt, 0)).toFixed(3)})`;
    el.style.opacity = (1 - outK).toFixed(3);
  },
};

/** The grain's tile (px): its noise repeats after this many, so the tiles join. */
const GRAIN = 284;
/**
 * Paper grain over everything (a print, not a screen): SVG's fractal noise in greys, faint over the picture. It is
 * worked out once: as a filter over the whole frame it would be run again on every frame.
 */
export function grain(root) {
  const cv = h('canvas', { width: 1920, height: 1080, style: 'position:absolute;left:0;top:0;image-rendering:pixelated' }, root), g = cv.getContext('2d');
  const tile = new OffscreenCanvas(GRAIN, GRAIN), pen = tile.getContext('2d'), px = pen.createImageData(GRAIN, GRAIN), table = turbulence(4), rg = [0, 0], ba = [0, 0];
  for (let y = 0, i = 3; y < GRAIN; y++) for (let x = 0; x < GRAIN; x++, i += 4) {
    fractal(table, 256 / GRAIN, 0, 1, x + 0.5, y + 0.5, rg); fractal(table, 256 / GRAIN, 2, 3, x + 0.5, y + 0.5, ba);
    const grey = clamp(0.2126 * rg[0] + 0.7152 * rg[1] + 0.0722 * ba[0]) ** (1 / 2.2);  // (the noise is linear light)
    px.data.fill(255 * grey, i - 3, i); px.data[i] = 255 * 0.16 * clamp(ba[1]);
  }
  pen.putImageData(px, 0, 0);
  g.fillStyle = g.createPattern(tile, 'repeat'); g.fillRect(0, 0, 1920, 1080);
}
