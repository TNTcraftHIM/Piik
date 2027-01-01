// F-main · the film put together: the world (paper and the printed ink fields under the room), the opening, the
// room, the scenes that leave it (the pier and the phone bar, the homes, the end), the
// said lines with the 免费 stamp, the speech bubbles, the cursor and the paper grain. Every motion runs at the full 60 frames, every frame a function of film time; what makes it hand-drawn keeps
// its own slow clock (the boil steps 8 times a second, the grain and the misregistered plates stand), and an impact
// pop decays over POP seconds (look.js).
import { Film, h, s } from '../../engine/core.js';
import { lerp, prog, E, spring, clickScale } from '../S-kit/kit.js';
import { box, fitSize } from '../S-kit/ui.js';
import { STRINGS } from './strings.js';
import { T, B, DURATION, BEAT, EIGHTH, SIXTEENTH } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, SAY, BIG, frameSvg, blobPath, starPath, SAYLOOK, SMALLLOOK, grain, popK, stampK } from './look.js';
import { roomScene, camAt, toScreen, onFrame, ui2w, tuanAt, SEAT, SEAT_Y, DOCK_BTN } from './room.js';
import { openingScene } from './opening.js';
import { emblemLayer } from './emblem.js';
import { pierScenes } from './pier.js';
import { homesScene, listScene, endScene } from './scenes.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;

// ---------------------------------------------------------------- the printed field behind the room
// [from, kind, cx, cy, r]: one ink shape at a time, swapped on the beat that causes it (dots from the share's burst; the
// star behind the fifth headshot; none while a feature card's camera is in the page; dots behind 大聪明's sulk; the
// yellow behind the list's wall and its star on 一个 Piik，全都有。)
const FIELDS = [
  [0, 'none'], [T.blast, 'dots', 1560, 360, 560], [T.back2, 'flat', 1420, 420, 640], [T.fifth, 'star', 1290, 470, 760],
  [B.multi, 'none'], [T.sulk, 'dots', 1500, 560, 520], [T.laugh, 'flat', 1300, 700, 560],
  [B.together, 'none'], [B.list, 'flat', 1020, 570, 640], [T.allSay, 'star', 1020, 570, 760],
  [B.last, 'none'],
];
function world(root) {
  const svg = frameSvg(root);
  s('rect', { width: FW, height: FH, fill: PAPER }, svg);
  const pat = s('pattern', { id: 'fmDotsW', width: 14, height: 14, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(18)' }, s('defs', {}, svg));
  s('circle', { cx: 7, cy: 7, r: 4.2, fill: PINK }, pat);
  const blob = s('path', { d: '' }, svg);
  let last = '';
  return t => {
    let i = 0;
    while (i + 1 < FIELDS.length && t >= FIELDS[i + 1][0]) i++;
    const [t0, kind, cx, cy, r] = FIELDS[i];
    const big = 1 + 0.1 * popK(t, t0);
    const key = `${i}:${big.toFixed(3)}`;
    if (key === last) return;
    last = key;
    blob.style.display = kind === 'none' ? 'none' : '';
    if (kind === 'none') return;
    blob.setAttribute('d', kind === 'star' ? starPath(cx, cy, r * big) : blobPath(cx, cy, r * big, 11 + i));
    blob.setAttribute('fill', kind === 'dots' ? 'url(#fmDotsW)' : YEL);
    blob.setAttribute('opacity', kind === 'dots' ? 0.9 : 0.85);
  };
}
// ---------------------------------------------------------------- the said lines and their small lines
// Every line stands in the corner every line uses, over the picture; the four feature cards' titles share one size
// (card); the list's sum lands big (look.js BIG). A line may start an eighth early or hold into the next row rather than
// cut its reading time (one row is 1.875 s).
/**
 * The line that answers the opening (交给 Piik！) bursts out on the share's burst where the eye already is, where he
 * clicked 开始分享 (Walter Murch's eye trace across a cut): every stamp at once, the row springing up round the click
 * (from `from` of its size, damping, Hz) to the film's biggest type (k), Piik its biggest word (word, em); it stands
 * there while the window grows round his game and flies, and on the eighth after the burst moves into the corner every
 * line uses (move), its words even again, there as 免费 lands beside it on the beat.
 */
const BURST = { k: 1.6, word: 1.3, from: 0.3, spring: [0.5, 4.4], move: [T.room, T.onWall - 0.02] };
/** A line dimmed from `dim` on (s) so that the moment there has the frame: down to `to` over d seconds. */
const DIM = { to: 0.4, d: 0.08 };
const holdOf = item => item.hold ?? BIG.hold, settleOf = item => item.settle ?? BIG.settle;
const SAY_OUT = 0.14;  // a said line's exit, from its end
/** The width the longest of the feature cards' titles may take; the four share the size it fits at. */
const CARD = { room: 740 };

function sayPlan(L) {
  const rows = key => L.say[key].split('\n');
  const S = L.small;
  return [
    // (the answer bursts out with the click's result where he clicked, BURST; the 免费 stamp lands beside it a beat
    // later, freeStamp. One row is shorter than three lines' reading time, so each of the next three starts an eighth
    // before its row's downbeat and holds to the next one's)
    { lines: rows('intro'), at: [T.blast], end: B.link - EIGHTH - 0.15, burst: true },
    { lines: rows('link'), at: [T.linkClick - EIGHTH, T.linkClick], end: T.seat[0] - EIGHTH - 0.15, small: S.noInstall, smallWith: true },
    { lines: rows('devices'), at: [T.seat[0] - EIGHTH, T.seat[0] + 0.1], end: B.watch - EIGHTH - 0.15, small: S.devices, smallWith: true },
    // (how, then the result: its small line lands alone with the homes, the line itself on the headshot that lands on
    // the four screens at once, T.same, while nothing else moves; it holds over 再来一个！ to just after the live fifth,
    // dimmed from the fifth so that the kill emblem has the frame, emblem.js)
    { lines: rows('delay'), at: [T.same, T.same], end: T.fifth + EIGHTH + SIXTEENTH - 0.16, small: S.delay, smallAt: T.homesIn, dim: T.fifth },
    // (after it, over the fifth's eruption and the danmaku that answers it, out before the phone bar)
    { lines: rows('jeer'), at: [T.fifth + EIGHTH + SIXTEENTH], end: B.phone - 0.15, small: S.jeer, smallWith: true },
    // (with the phone bar's first frame: 小圆 at the pier with her phone; its second row an eighth later)
    { lines: rows('phone'), at: [B.phone, B.phone + EIGHTH], end: B.multi - 0.15, small: S.phone, smallWith: true },
    { lines: rows('multi'), at: [B.multi], end: B.remote - SAY_OUT, small: S.multi, card: true },
    { lines: rows('remote'), at: [B.remote], end: T.sulk - SAY_OUT, small: S.remote, card: true },
    { lines: rows('together'), at: [B.together], end: B.voice - SAY_OUT, small: S.together, card: true },
    { lines: rows('voice'), at: [B.voice], end: B.list - SAY_OUT, small: S.voice, card: true },
    // (the list's sum, big over its wall on the second bar's downbeat, its second row an eighth later;
    // it settles into the corner and holds to the row's end)
    { lines: rows('allInOne'), at: [T.allSay, T.allSay + EIGHTH], end: B.last - SAY_OUT, big: true },
    // (the last call holds into the last page's first beat, out before the page's own line)
    { lines: rows('last'), at: [B.last, B.last + EIGHTH], end: T.endHops[0] - 0.15 },
  ];
}
const smallAt = item => item.smallAt ?? Math.max(item.at.at(-1) + (item.smallWith ? 0 : 0.25), item.big ? item.at[0] + holdOf(item) + settleOf(item) : 0);
/**
 * The 免费 stamp: a round print slammed down beside 交给 Piik！ a beat after the burst, in the end chips' dress (the
 * film's say face in blue on the yellow, the pink plate off register) with a stamp's inner dotted ring; it stands until
 * the line leaves and goes with it. Centre and radii (screen px), the word's size, its tilt (deg), the pink ring it
 * throws on landing (radius from, to; seconds).
 */
const FREE = { at: [578, 336], r: 150, inner: 130, size: 104, tilt: -10, ring: [150, 270, 0.3], plate: [12, 10] };
function freeStamp(root, L) {
  const intro = sayPlan(L)[0], t0 = T.blast + BEAT, end = intro.end;
  const svg = frameSvg(root, 'pointer-events:none');
  const ringEl = s('circle', { cx: FREE.at[0], cy: FREE.at[1], fill: 'none', stroke: PINK }, svg);
  const g = s('g', {}, svg);
  s('circle', { cx: FREE.plate[0], cy: FREE.plate[1], r: FREE.r, fill: MIS }, g);
  s('circle', { r: FREE.r, fill: YEL, stroke: BLUE, 'stroke-width': 9 }, g);
  s('circle', { r: FREE.inner, fill: 'none', stroke: BLUE, 'stroke-width': 5, 'stroke-dasharray': '0.1 15', 'stroke-linecap': 'round' }, g);
  const at = { 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-family': F.say, 'font-size': FREE.size, text: L.say.free };
  s('text', { ...at, x: 6, y: 5, fill: MIS }, g);
  s('text', { ...at, x: 0, y: 0, fill: BLUE }, g);
  return t => {
    const q = t - t0, on = q >= 0 && t < end + SAY_OUT + 0.02;
    svg.style.display = on ? '' : 'none';
    if (!on) return;
    const outK = E.in3(prog(end, end + SAY_OUT, t)), k = stampK(q) * (1 - 0.15 * outK);
    g.setAttribute('transform', `translate(${FREE.at[0]} ${FREE.at[1]}) rotate(${f2(FREE.tilt + 8 * (1 - E.out2(Math.min(1, q / (2 * EIGHTH)))))}) scale(${k.toFixed(3)})`);
    g.setAttribute('opacity', f2(1 - outK));
    const [r0, r1, dur] = FREE.ring, rq = q / dur;
    ringEl.style.display = rq < 1 ? '' : 'none';
    if (rq < 1) { ringEl.setAttribute('r', f2(lerp(r0, r1, E.out3(rq)))); ringEl.setAttribute('stroke-width', f2(14 * (1 - rq))); }
  };
}
/** The stamps of a row that spell `word` (each stamp a character or a word of it). */
function stampsOf(spans, txt, word) {
  const i0 = txt.indexOf(word), out = [];
  let p = 0;
  for (const sp of spans) {
    const i = txt.indexOf(sp.textContent, p);
    if (i0 >= 0 && i >= i0 && i + sp.textContent.length <= i0 + word.length) out.push(sp);
    p = i + sp.textContent.length;
  }
  return out;
}
const dimOf = (item, t) => (item.dim == null ? 1 : 1 - (1 - DIM.to) * E.out2(prog(item.dim, item.dim + DIM.d, t)));
function buildType(root, L, lang) {
  // the feature cards' titles share one size: the said lines' own, or smaller as the longest needs
  const cardSize = Math.min(SAY.size, ...['multi', 'remote', 'together', 'voice'].map(k => fitSize(L.say[k], z => `400 ${z}px ${F.say}`, SAY.size, CARD.room)));
  // where he clicked 开始分享, on the frame the moment before the burst
  const click = onFrame(T.blast - 1e-3, ...DOCK_BTN);
  const says = sayPlan(L).map(item => {
    const pos = item.pos || SAY;
    const size = item.card ? cardSize : SAY.size;
    const g = h('div', { class: 'abs' }, root);
    Object.assign(g.style, { width: '1920px', height: '1080px', transformOrigin: `${pos.x}px ${pos.y}px` });
    const rows = item.lines.map((txt, li) => {
      const row = h('div', { class: 'abs' }, g);
      Object.assign(row.style, { left: pos.x + 'px', top: pos.y + li * SAY.gap + 'px', whiteSpace: 'nowrap', transformOrigin: '0 50%' });
      const slab = SAYLOOK.slab(row, li);
      const at = item.at[li] ?? item.at[0];
      const stamps = SAYLOOK.stamps(row, txt, lang, item.words && li === 0 ? item.words.map(w => w - at) : null);
      SAYLOOK.styleRow(row, size);
      const name = item.burst ? stampsOf(stamps.spans, txt, L.app) : [];
      if (item.burst) {
        stamps.offs = stamps.offs.map(() => 0);
        row.style.transformOrigin = '0 0';
      }
      return { row, slab, stamps, at, name };
    });
    return { item, g, rows, pos };
  });
  const sm = says.filter(({ item }) => item.small).map(({ item, pos }) => {
    const el = h('div', { class: 'abs', text: item.small }, root);
    SMALLLOOK.style(el);
    el.style.left = (pos.x - 6) + 'px';
    el.style.top = pos.y + item.lines.length * SAY.gap + 26 + 'px';
    return { item: { at: smallAt(item), end: item.end, dim: item.dim }, el };
  });
  const stamp = freeStamp(root, L);
  return t => {
    stamp(t);
    for (const { item, g, rows, pos } of says) {
      const on = t >= item.at[0] - 0.1 && t < item.end + SAY_OUT + 0.02;
      g.style.display = on ? '' : 'none';
      if (!on) continue;
      if (item.big) g.style.transform = `scale(${f2(lerp(item.k ?? BIG.k, 1, E.io2(prog(item.at[0] + holdOf(item), item.at[0] + holdOf(item) + settleOf(item), t))))})`;
      if (item.dim != null) g.style.opacity = f2(dimOf(item, t));
      const outK = E.in3(prog(item.end, item.end + SAY_OUT, t));
      rows.forEach(({ row, slab, stamps, at, name }) => {
        const lt = t - at, shown = lt >= (item.burst ? 0 : -0.02);
        row.style.display = shown ? '' : 'none';
        if (!shown) return;
        if (item.burst) {
          // (from the click, its middle there, to its corner, its top left there)
          const q = E.io2(prog(...BURST.move, t)), k = lerp(BURST.k * lerp(BURST.from, 1, spring(lt, ...BURST.spring)), 1, q), c = 50 * (1 - q);
          row.style.left = f2(lerp(click[0], pos.x, q)) + 'px';
          row.style.top = f2(lerp(click[1], pos.y, q)) + 'px';
          row.style.transform = `scale(${k.toFixed(4)}) translate(${f2(-c)}%,${f2(-c)}%)`;
          for (const sp of name) sp.style.fontSize = lerp(BURST.word, 1, q).toFixed(3) + 'em';
        }
        SAYLOOK.animRow(slab, stamps, lt, outK);
      });
    }
    for (const { item, el } of sm) {
      const on = t >= item.at && t < item.end + 0.14;
      el.style.display = on ? '' : 'none';
      if (on) SMALLLOOK.anim(el, t - item.at, E.in3(prog(item.end, item.end + 0.12, t)));
      if (on && item.dim != null) el.style.opacity = f2(dimOf(item, t) * +el.style.opacity);
    }
  };
}

// ---------------------------------------------------------------- speech bubbles (who says it, where)
/**
 * The bubble as printed: its line, the box's corner radius (outer), the tail's reach below the box and its base; the
 * least distance from the frame's edges.
 */
const BUBBLE = { line: 7, r: 44, reach: 64, base: 54, inset: 16 };
/**
 * The bubble's outline, the box and its tail as ONE closed path on the line's centre (w × hh is the box): the line runs
 * on round the tail and one misregistered pink plate lies under the whole. The tail's base stands on the box's straight
 * bottom edge; its tip points down at the speaker's head ('right': the head below the box's left end; 'up': at tipX;
 * 'at': the base at the left end as 'right', the tip where it is given, below and left of the box).
 */
const tailBase = r => BUBBLE.line / 2 + r + 6;
function bubblePath(w, hh, side, tipX = w / 2 - 40, tip = null) {
  const i = BUBBLE.line / 2, x0 = i, y0 = i, x1 = w - i, y1 = hh - i, r = Math.min(BUBBLE.r, hh / 2) - i;
  const b0 = side === 'up' ? Math.max(x0 + r + 4, Math.min(x1 - r - 4 - BUBBLE.base, tipX + 10)) : tailBase(r), b1 = b0 + BUBBLE.base;
  const [tx, ty] = tip ?? (side === 'right' ? [20, hh + BUBBLE.reach] : [tipX, hh + BUBBLE.reach]);
  const A = (x, y) => `A${f2(r)} ${f2(r)} 0 0 1 ${f2(x)} ${f2(y)}`;
  return `M${f2(x0 + r)} ${f2(y0)}H${f2(x1 - r)}${A(x1, y0 + r)}V${f2(y1 - r)}${A(x1 - r, y1)}H${f2(b1)}L${f2(tx)} ${f2(ty)}` +
    `L${f2(b0)} ${f2(y1)}H${f2(x0 + r)}${A(x0, y1 - r)}V${f2(y0 + r)}${A(x0 + r, y0)}Z`;
}
function buildBubbles(root, L) {
  const wall = at => t => toScreen(camAt(t), ...at);
  const items = [
    // 快看！: his shout at the top of his leap, the box beside his head on the side he points to (Piik's window opens
    // only once it is gone); its short tail towards his head (tuanAt, room.js) draws in as the camera follows his hand
    // down to his laptop; the box goes after
    {
      text: L.bubble.look, at: T.shout, end: T.mouse + 0.08, spot: [1160, 330], tail: 120, tailIn: [T.mouse, 0.05], side: 'at', fadeOut: 0.07,
    },
    // (over 大聪明's crown as the window opens onto him)
    { text: L.bubble.sulk, at: T.sulk, end: T.sulk + 1.25, anchor: wall([SEAT.cong, SEAT_Y - 139 - 52]), side: 'up' },
  ].map(it => {
    const pad = BUBBLE.line, k = (it.px ?? 104) / 104;
    const el = box(root, 0, 0, null, null, { padding: `${f2(18 * k + pad)}px ${f2(40 * k + pad)}px ${f2(24 * k + pad)}px`, font: `400 ${it.px ?? 104}px ${F.say}`, color: BLUE, whiteSpace: 'nowrap', lineHeight: '1.06', transformOrigin: it.side === 'up' ? '50% 100%' : '0% 100%' });
    const shape = s('svg', { style: 'position:absolute;left:0;top:0;overflow:visible' }, el);
    const plate = s('path', { fill: MIS, transform: 'translate(10 9)' }, shape);
    const body = s('path', { fill: PAPER, stroke: BLUE, 'stroke-width': BUBBLE.line, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, shape);
    const word = h('span', { text: it.text }, el);
    word.style.position = 'relative';
    return { ...it, el, shape, plate, body, size: '' };
  });
  return t => {
    for (const it of items) {
      const on = t >= it.at && t < it.end;
      it.el.style.display = on ? '' : 'none';
      if (!on) continue;
      const w = it.el.offsetWidth || 400, hh = it.el.offsetHeight || 150;
      let x, y, tipX = 0, tip = null;
      if (it.side === 'at') {
        // (his shout: the box on its spot; the tail from its base towards his head's centre, at most it.tail long and
        // never into his head, drawn in to nothing over it.tailIn)
        const { head: [cx, cy], r } = tuanAt(t);
        [x, y] = it.spot;
        const bx = x + tailBase(Math.min(BUBBLE.r, hh / 2) - BUBBLE.line / 2) + BUBBLE.base / 2, by = y + hh - BUBBLE.line / 2;
        const d = Math.hypot(bx - cx, by - cy) || 1, [t0, dur] = it.tailIn;
        const len = Math.max(0, Math.min(d - r - 16, it.tail)) * (1 - E.io2(prog(t0, t0 + dur, t)));
        tip = [Math.round(bx + (cx - bx) / d * len - x), Math.round(by + (cy - by) / d * len - y)];
      } else {
        const [hx, hy] = it.anchor(t);
        // (a bubble beside or over its speaker stays inside the frame; its tail still points at the head)
        x = it.side === 'right' ? hx + 70 : hx - w / 2;
        x = Math.max(BUBBLE.inset, Math.min(FW - BUBBLE.inset - w, x));
        y = it.side === 'right' ? Math.max(BUBBLE.inset, hy - 110 - hh) : hy - 110 - hh;
        tipX = Math.round(hx - x);
      }
      const size = `${w}x${hh}x${it.side === 'up' ? tipX : 0}x${tip}`;
      if (size !== it.size) {
        const d = bubblePath(w, hh, it.side, tipX, tip);
        it.shape.setAttribute('width', w); it.shape.setAttribute('height', hh);
        it.plate.setAttribute('d', d); it.body.setAttribute('d', d);
        it.size = size;
      }
      const out = it.fadeOut ? E.in2(prog(it.end - it.fadeOut, it.end, t)) : 0;
      it.el.style.left = f2(x) + 'px'; it.el.style.top = f2(y) + 'px';
      it.el.style.opacity = f2(1 - out);
      it.el.style.transform = `scale(${f2((1 + 0.18 * popK(t, it.at)) * (1 - 0.14 * out))}) rotate(${it.side === 'up' ? 2 : -3}deg)`;
    }
  };
}

// ---------------------------------------------------------------- the cursor (阿团's hand on the room page: the link beat)
function buildCursor(root, { page }) {
  const el = s('svg', { width: 120, height: 120, viewBox: '0 0 30 30', style: 'position:absolute;left:0;top:0;overflow:visible' }, root);
  const g = s('g', {}, el);
  s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: MIS, transform: 'translate(1.6 1.6)' }, g);
  s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: BLUE, stroke: PAPER, 'stroke-width': 2, 'stroke-linejoin': 'round' }, g);
  const ringEl = s('svg', { width: 10, height: 10, style: 'position:absolute;left:0;top:0;overflow:visible' }, root);
  const rc = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 6 }, ringEl);
  const at = (t, wxy) => toScreen(camAt(t), wxy[0], wxy[1]);
  const W = (name, t) => at(t, ui2w(...page.at(name, t)));
  const tip = ([x, y]) => [x - 8, y - 6];
  const by = ([x, y], dx, dy) => [x + dx, y + dy];
  const OFF = [1720, 1180];
  const CL = [T.linkClick, T.copyClick];
  // (on the page's buttons in the link beat, away as the plane folds; the opening draws his cursor on his screen,
  // opening.js, and 阿点's pointer is the room's, room.js)
  const SHOW = [[T.linkClick - 0.3, T.copied + 0.3]];
  const two = (tc, p) => [[tc - 0.1, tip(p)], [tc, tip(p)]];
  const KEYS = () => [
    [T.linkClick - 0.3, by(W('link', T.linkClick), 150, 230)],
    ...two(T.linkClick, W('link', T.linkClick)), ...two(T.copyClick, W('copy', T.copyClick)),
    [T.copied + 0.3, OFF],
  ];
  let keys = null;
  return t => {
    keys = keys || KEYS();
    let i = 1;
    while (i < keys.length - 1 && keys[i][0] <= t) i++;
    const a = keys[i - 1], b = keys[i];
    const q = t <= a[0] ? 0 : t >= b[0] ? 1 : E.io3((t - a[0]) / (b[0] - a[0]));
    const dx = b[1][0] - a[1][0], dy = b[1][1] - a[1][1], d = Math.hypot(dx, dy) || 1;
    const bow = Math.sin(Math.PI * q) * Math.min(80, d * 0.12);
    let x = lerp(a[1][0], b[1][0], q) + (dy / d) * bow, y = lerp(a[1][1], b[1][1], q) - (dx / d) * bow;
    const k = CL.reduce((m, c) => Math.min(m, clickScale(t, c)), 1);
    const visible = SHOW.some(([a0, a1]) => t >= a0 && t < a1);
    el.style.display = visible ? '' : 'none';
    el.style.transform = `translate(${f2(x)}px,${f2(y)}px) scale(${k.toFixed(3)})`;
    el.style.transformOrigin = '12px 8px';
    const lastC = CL.filter(c => t >= c).pop();
    const rq = lastC != null ? (t - lastC) / 0.28 : 2;
    ringEl.style.display = visible && rq >= 0 && rq < 1 ? '' : 'none';
    if (rq >= 0 && rq < 1) {
      ringEl.style.transform = `translate(${f2(x + 12)}px,${f2(y + 8)}px)`;
      rc.setAttribute('r', f2(10 + 46 * E.out3(rq)));
      rc.setAttribute('stroke-width', f2(8 * (1 - rq)));
    }
  };
}

export function makeFilm(stage, lang) {
  const L = STRINGS[lang];
  const film = new Film({ stage, width: FW, height: FH, duration: DURATION, lang, background: PAPER });
  // Latin words set in the Chinese interface face take its proportional punctuation (its ’ and … are full width by
  // default). The pages set their faces with the `font` shorthand, which resets the variant, so the rule is important.
  if (lang !== 'zh') {
    stage.classList.add('fm-latin');
    h('style', { text: '.fm-latin, .fm-latin * { font-variant-east-asian: proportional-width !important; }' }, stage);
  }
  film.layer('world', root => world(root), 0);
  const room = roomScene(film, L);
  openingScene(film, L);
  film.layer('emblem', root => emblemLayer(root, room), 13);
  pierScenes(film, L);
  homesScene(film, L);
  listScene(film, L);
  endScene(film, L);
  film.layer('type', root => buildType(root, L, lang), 40);
  film.layer('bubbles', root => buildBubbles(root, L), 42);
  film.layer('cursor', root => buildCursor(root, room), 60);
  film.layer('grain', root => grain(root), 80);
  return film;
}
