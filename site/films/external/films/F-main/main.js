// F-main · the film put together: the world (paper and the printed ink fields), the room, the scenes that leave it,
// the said lines, the speech bubbles, the cursor and the paper grain. Every motion runs at the full 60 frames, every
// frame a function of film time; what makes it hand-drawn keeps its own slow clock (the boil steps 8 times a second,
// the grain and the misregistered plates stand), and an impact pop decays over POP seconds (look.js).
import { Film, h, s } from '../../engine/core.js';
import { lerp, prog, E, clickScale, spring } from '../S-kit/kit.js';
import { box } from '../S-kit/ui.js';
import { STRINGS } from './strings.js';
import { T, B, DURATION } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, SAY, frameSvg, blobPath, SAYLOOK, SMALLLOOK, grain, popK } from './look.js';
import { roomScene, camAt, toScreen, ui2w, TUAN_HEAD, HEAD, ICON_AT, CUT_IN } from './room.js';
import { homesScene, danmakuScene, popoutScene, posterScene, endScene, POP_TGT, END_TGT } from './scenes.js';
import { playScene } from './play.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;

// ---------------------------------------------------------------- the printed field behind the room
// [from, kind, cx, cy, r]: one ink shape at a time, swapped on the beat that causes it
const FIELDS = [
  [0, 'star', 980, 400, 600], [T.turn + 0.25, 'none'], [T.blast, 'dots', 1560, 360, 560], [T.shareLand, 'flat', 1420, 420, 640],
  [B.anyone, 'dots', 1500, 380, 560], [B.phone, 'flat', 1440, 600, 470], [B.voice, 'dots', 1300, 760, 520], [B.chat, 'flat', 1520, 420, 520],
  [B.sync, 'dots', 1380, 420, 600], [B.danmaku + 0.01, 'dots', 560, 560, 440],
  [B.popout, 'none'], [B.stop, 'star', 980, 400, 600], [T.stopTurn, 'dots', 1426, 760, 560],
];
function world(root) {
  const svg = frameSvg(root);
  s('rect', { width: FW, height: FH, fill: PAPER }, svg);
  const pat = s('pattern', { id: 'fmDotsW', width: 14, height: 14, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(18)' }, s('defs', {}, svg));
  s('circle', { cx: 7, cy: 7, r: 4.2, fill: PINK }, pat);
  const blob = s('path', { d: '' }, svg);
  const star = (cx, cy, r, n = 16) => { let d = ''; for (let i = 0; i < n * 2; i++) { const a = (i / (n * 2)) * Math.PI * 2, rr = i % 2 ? r * (0.62 + 0.08 * Math.sin(i * 7)) : r; d += `${i ? 'L' : 'M'}${f2(cx + Math.cos(a) * rr)} ${f2(cy + Math.sin(a) * rr)}`; } return d + 'Z'; };
  let last = '';
  return t => {
    let i = 0;
    while (i + 1 < FIELDS.length && t >= FIELDS[i + 1][0]) i++;
    const [t0, kind, cx, cy, r] = FIELDS[i];
    // each field is printed with a small kick, the star again on the two landings
    const big = 1 + 0.1 * Math.max(popK(t, t0), kind === 'star' ? popK(t, i === 0 ? T.land : T.stopLand) : 0);
    const key = `${i}:${big.toFixed(3)}`;
    if (key === last) return;
    last = key;
    blob.style.display = kind === 'none' ? 'none' : '';
    if (kind === 'none') return;
    blob.setAttribute('d', kind === 'star' ? star(cx, cy, r * big) : blobPath(cx, cy, r * big, 11 + i));
    blob.setAttribute('fill', kind === 'dots' ? 'url(#fmDotsW)' : YEL);
    blob.setAttribute('opacity', kind === 'dots' ? 0.9 : 0.85);
  };
}

// ---------------------------------------------------------------- the said lines, the small lines, the two labels
/**
 * The lines that carry the film (Piik's introduction, the sum of the poster, the climax) land as the biggest type of
 * the film at their moment, anchored on the corner every line uses, stand BIG.hold seconds, then settle into that
 * corner box.
 */
const BIG = { k: 1.6, hold: 0.6, settle: 0.35 };
/**
 * Each said line, and the small line under it (strings.js says which lines carry one): the small line comes an eighth
 * after the line's last row, for a big line not before it has settled into its corner, and goes with the line.
 */
const SAY_OUT = 0.14;  // a said line's exit, from its end: a line handing its corner to the next ends this much before it

function sayPlan(L) {
  const rows = key => L.say[key].split('\n');
  const S = L.small;
  return [
    // (its third row, 但…, with the first problem; gone before the next line comes)
    { lines: rows('hook'), at: [T.turn, T.turn + 0.25, T.stamps[0]], end: T.introSay - SAY_OUT },
    // (big while the icon is held, its second row, Piik！, as Piika comes out of the icon; gone when Piika's blast
    // stamps the next line, so the corner never reads 双击 Piik！)
    { lines: rows('intro'), at: [T.introSay, T.piikaOut], end: T.blast - SAY_OUT, big: true },
    // (once the five are blown away: its second row an eighth after the first, as the launcher springs out)
    { lines: rows('dbl'), at: [T.blast, T.blast + 0.25], end: B.link - 0.25, small: S.free },
    { lines: rows('link'), at: [B.link, B.link + 0.25], end: B.seat - 0.1, small: S.noInstall },
    { lines: rows('devices'), at: [T.seat[0], T.seat[2]], words: T.seat, end: B.share + 0.1, small: S.devices },
    { lines: rows('share'), at: [T.shareClick + 0.25, T.shareClick + 0.5], end: B.delay + 0.75, small: S.share },
    { lines: rows('delay'), at: [T.homesIn + 1.0, T.homesIn + 1.5], end: T.homesOut + 0.75, small: S.delay },
    { lines: rows('anyone'), at: [B.anyone + 0.5, B.anyone + 1.0], end: B.phone - 0.1, small: S.anyone },
    { lines: rows('phone'), at: [B.phone, B.phone + 0.25], end: B.voice - 0.1, small: S.phone },
    // (gone before the camera goes up to the chat: the page comes back into the frame with that move, room.js)
    { lines: rows('voice'), at: [B.voice, B.voice + 0.25], end: B.chat - 0.3, small: S.voice },
    { lines: rows('chat'), at: [B.chat, B.chat + 0.25], end: B.sync - 0.1, small: S.chat },
    { lines: rows('sync'), at: [B.sync + 0.5, B.sync + 1.0], end: B.help - 0.1, small: S.sync },
    { lines: rows('help'), at: [B.help + 0.5, B.help + 1.0], end: B.party - 0.1, small: S.help },
    { lines: rows('party'), at: [B.party, B.party + 0.25], end: B.danmaku - 0.1, small: S.party },
    { lines: [L.label.danmaku], at: [B.danmaku], end: B.tomato - 0.1 },
    { lines: [L.label.tomato], at: [B.tomato], end: B.popout - 0.1 },
    { lines: rows('light'), at: [B.popout + 0.5, B.popout + 1.0], end: B.stop - 0.1 },
    // (its second row an eighth after the first, so both stand their reading time before the climax replaces them)
    { lines: rows('allInOne'), at: [T.allSay, T.allSay + 0.25], end: T.climaxSay - 0.1, big: true },
    // (its second row on the splat, the heaviest hit)
    { lines: rows('climax'), at: [T.climaxSay, T.wow], end: T.sayOut, big: true },
    { lines: rows('last'), at: [B.last, B.last + 0.5], end: B.end - 0.1 },
  ];
}
const smallAt = item => Math.max(item.at.at(-1) + 0.25, item.big ? item.at[0] + BIG.hold + BIG.settle : 0);
function buildType(root, L, lang) {
  const says = sayPlan(L).map(item => {
    const g = h('div', { class: 'abs' }, root);
    Object.assign(g.style, { width: '1920px', height: '1080px', transformOrigin: `${SAY.x}px ${SAY.y}px` });
    const rows = item.lines.map((txt, li) => {
      const row = h('div', { class: 'abs' }, g);
      Object.assign(row.style, { left: SAY.x + 'px', top: SAY.y + li * SAY.gap + 'px', whiteSpace: 'nowrap', transformOrigin: '0 50%' });
      const slab = SAYLOOK.slab(row, li);
      const at = item.at[li] ?? item.at[0];
      // (a stepped first row: each device is stamped as its friend lands on the couch)
      const stamps = SAYLOOK.stamps(row, txt, lang, item.words && li === 0 ? item.words.map(w => w - at) : null);
      SAYLOOK.styleRow(row);
      return { row, slab, stamps, at };
    });
    return { item, g, rows };
  });
  const sm = says.filter(({ item }) => item.small).map(({ item }) => {
    const el = h('div', { class: 'abs', text: item.small }, root);
    SMALLLOOK.style(el);
    el.style.top = SAY.y + item.lines.length * SAY.gap + 26 + 'px';
    return { item: { at: smallAt(item), end: item.end }, el };
  });
  return t => {
    for (const { item, g, rows } of says) {
      const on = t >= item.at[0] - 0.1 && t < item.end + SAY_OUT + 0.02;
      g.style.display = on ? '' : 'none';
      if (!on) continue;
      if (item.big) g.style.transform = `scale(${f2(lerp(BIG.k, 1, E.io2(prog(item.at[0] + BIG.hold, item.at[0] + BIG.hold + BIG.settle, t))))})`;
      const outK = E.in3(prog(item.end, item.end + SAY_OUT, t));
      rows.forEach(({ row, slab, stamps, at }) => {
        const lt = t - at;
        row.style.display = lt >= -0.02 ? '' : 'none';
        if (lt >= -0.02) SAYLOOK.animRow(slab, stamps, lt, outK);
      });
    }
    for (const { item, el } of sm) {
      const on = t >= item.at && t < item.end + 0.14;
      el.style.display = on ? '' : 'none';
      if (on) SMALLLOOK.anim(el, t - item.at, E.in3(prog(item.end, item.end + 0.12, t)));
    }
  };
}

// ---------------------------------------------------------------- speech bubbles (who says it, where)
/** The bubble as printed: its line, the box's corner radius (outer), the tail's reach below the box and its base. */
const BUBBLE = { line: 7, r: 44, reach: 64, base: 54 };
/**
 * The bubble's outline, the box and its tail as ONE closed path on the line's centre (w × hh is the box): the line runs
 * on round the tail and one misregistered pink plate lies under the whole, so nothing has to cover a join. The tail's
 * base stands on the box's straight bottom edge, clear of the rounded corner; its tip points down at the speaker's
 * head ('right': the head below the box's left end; 'up': below its middle).
 */
function bubblePath(w, hh, side) {
  const i = BUBBLE.line / 2, x0 = i, y0 = i, x1 = w - i, y1 = hh - i, r = BUBBLE.r - i;
  const b0 = side === 'right' ? x0 + r + 6 : w / 2 - 30, b1 = b0 + BUBBLE.base;
  const [tx, ty] = side === 'right' ? [20, hh + BUBBLE.reach] : [w / 2 - 40, hh + BUBBLE.reach];
  const A = (x, y) => `A${f2(r)} ${f2(r)} 0 0 1 ${f2(x)} ${f2(y)}`;
  return `M${f2(x0 + r)} ${f2(y0)}H${f2(x1 - r)}${A(x1, y0 + r)}V${f2(y1 - r)}${A(x1 - r, y1)}H${f2(b1)}L${f2(tx)} ${f2(ty)}` +
    `L${f2(b0)} ${f2(y1)}H${f2(x0 + r)}${A(x0, y1 - r)}V${f2(y0 + r)}${A(x0 + r, y0)}Z`;
}
function buildBubbles(root, L) {
  const head = t => { const c = camAt(t); return toScreen(c, TUAN_HEAD[0], TUAN_HEAD[1]); };
  const couchHead = t => { const c = camAt(Math.min(t, B.poster - 0.01)); return toScreen(c, ...HEAD('yuan')); };
  const items = [
    // (once the camera is back out on him from the game's smash)
    { text: L.bubble.look, at: T.look, end: T.turn + 0.25, anchor: head, side: 'right' },
    { text: L.bubble.look, at: T.stopLand, end: T.stopLand + 1.2, anchor: head, side: 'right' },
    { text: L.bubble.watching, at: T.watching, end: T.watching + 1.25, anchor: couchHead, side: 'up' },
  ].map(it => {
    // (the padding includes the line's width, so the box is the size the bordered box had)
    const pad = BUBBLE.line;
    const el = box(root, 0, 0, null, null, { padding: `${18 + pad}px ${40 + pad}px ${24 + pad}px`, font: `400 104px ${F.say}`, color: BLUE, whiteSpace: 'nowrap', lineHeight: '1.06', transformOrigin: it.side === 'right' ? '0% 100%' : '50% 100%' });
    const shape = s('svg', { style: 'position:absolute;left:0;top:0;overflow:visible' }, el);
    const plate = s('path', { fill: MIS, transform: 'translate(10 9)' }, shape);
    const body = s('path', { fill: PAPER, stroke: BLUE, 'stroke-width': BUBBLE.line, 'stroke-linejoin': 'round' }, shape);
    const word = h('span', { text: it.text }, el);
    word.style.position = 'relative'; // (over the shape, which is placed absolutely before it)
    return { ...it, el, shape, plate, body, size: '' };
  });
  return t => {
    for (const it of items) {
      const on = t >= it.at && t < it.end;
      it.el.style.display = on ? '' : 'none';
      if (!on) continue;
      const [hx, hy] = it.anchor(t);
      const w = it.el.offsetWidth || 400, hh = it.el.offsetHeight || 150;
      const size = `${w}x${hh}`;
      if (size !== it.size) {
        const d = bubblePath(w, hh, it.side);
        it.shape.setAttribute('width', w); it.shape.setAttribute('height', hh);
        it.plate.setAttribute('d', d); it.body.setAttribute('d', d);
        it.size = size;
      }
      const x = it.side === 'right' ? hx + 70 : hx - w / 2, y = hy - 110 - hh;
      it.el.style.left = f2(x) + 'px'; it.el.style.top = f2(y) + 'px';
      it.el.style.transform = `scale(${f2(1 + 0.18 * popK(t, it.at))}) rotate(${it.side === 'right' ? -3 : 2}deg)`;
    }
  };
}

// ---------------------------------------------------------------- the cursor (a viewer's hand on 阿团's computer)
function buildCursor(root, page) {
  const el = s('svg', { width: 120, height: 120, viewBox: '0 0 30 30', style: 'position:absolute;left:0;top:0;overflow:visible' }, root);
  const g = s('g', {}, el);
  s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: MIS, transform: 'translate(1.6 1.6)' }, g);
  s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: BLUE, stroke: PAPER, 'stroke-width': 2, 'stroke-linejoin': 'round' }, g);
  const ringEl = s('svg', { width: 10, height: 10, style: 'position:absolute;left:0;top:0;overflow:visible' }, root);
  const rc = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 6 }, ringEl);
  const at = (t, wxy) => toScreen(camAt(t), wxy[0], wxy[1]);
  const W = (name, t) => at(t, ui2w(...page.at(name, t)));
  const tip = ([x, y]) => [x - 8, y - 6];
  const OFF = [1720, 1180], ICONW = ICON_AT;
  const CL = [T.clickA, T.clickB, T.startClick, T.createClick, T.linkClick, T.copyClick, T.shareClick, T.cardClick, T.soundClick,
    T.syncUrl, T.syncStart, T.pause, T.popClick + 0.25, T.lastClickA, T.lastClickB];
  // (gone while the new room stands alone: nothing in it is pressed; gone through help and party, where the pointer
  // on his screen is 阿点's, play.js)
  // (gone from the burst until after the blast: nothing crosses Piika's pose)
  const SHOW = [[T.iconPop + 0.05, T.clickB + 0.15], [T.blast + 0.3, T.createClick + 0.35], [T.linkClick - 0.3, T.copyClick + 0.9], [T.shareClick - 0.6, T.soundClick + 0.7], [T.syncUrl - 0.5, T.seek + 0.6],
    [T.popClick, T.popSmall + 0.4], [T.lastClickA - 0.45, T.lastClickB + 0.2]];
  const two = (tc, p) => [[tc - 0.12, tip(p)], [tc, tip(p)]];
  const KEYS = () => [
    // (it comes to the icon late in the hold, so nothing crosses the icon before it)
    [0, OFF], [T.clickA - 0.55, [1500, 1160]],
    ...two(T.clickA, at(T.clickA, ICONW)), [T.clickB, tip(at(T.clickB, ICONW))], [T.clickB + 0.15, tip(at(T.clickB, ICONW))],
    [T.blast + 0.3, [1500, 1160]],
    // on 启动 in the whole room, still on it after the cut in
    [CUT_IN - 0.001, tip(W('start', CUT_IN - 0.01))], [CUT_IN, tip(W('start', CUT_IN))],
    ...two(T.startClick, W('start', T.startClick)), ...two(T.createClick, W('create', T.createClick)),
    [T.linkClick - 0.3, (([x, y]) => [x + 150, y + 230])(W('link', T.linkClick))], // back once the camera has opened on the whole room
    ...two(T.linkClick, W('link', T.linkClick)), ...two(T.copyClick, W('copy', T.copyClick)),
    [T.copyClick + 0.9, OFF], [T.shareClick - 0.6, OFF],
    ...two(T.shareClick, W('share', T.shareClick)), ...two(T.cardClick, W('card', T.cardClick)), ...two(T.soundClick, W('sound', T.soundClick)),
    [T.soundClick + 0.7, OFF], [T.syncUrl - 0.5, OFF],
    ...two(T.syncUrl, W('url', T.syncUrl)), ...two(T.syncStart, W('watchBtn', T.syncStart)),
    ...two(T.pause, W('pause', T.pause)), [T.seek, tip(W('pause', T.pause))], [T.seek + 0.6, OFF],
    [T.popClick, [1700, 1180]], ...two(T.popClick + 0.25, POP_TGT), [T.popSmall + 0.4, [1700, 1180]],
    [T.lastClickA - 0.45, [1000, 1180]], ...two(T.lastClickA, END_TGT), [T.lastClickB, tip(END_TGT)], [T.lastClickB + 0.6, [1040, 1200]],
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
    // between the two clicks the hand stays on the icon
    if (t > T.clickA && t < T.clickB) [x, y] = tip(at(t, ICONW));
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
  homesScene(film, L);
  playScene(film, L);
  danmakuScene(film, L);
  popoutScene(film, L);
  posterScene(film, L);
  endScene(film, L);
  film.layer('type', root => buildType(root, L, lang), 40);
  film.layer('bubbles', root => buildBubbles(root, L), 42);
  film.layer('cursor', root => buildCursor(root, room.page), 60);
  film.layer('grain', root => grain(root), 80);
  return film;
}
