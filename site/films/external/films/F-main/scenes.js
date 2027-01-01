// F-main · the scenes that leave the room, and the list on its wall. The watch row's four homes (the watch downbeat to
// two beats in) cover the frame while they play (the room runs on under them); the list row's chips and price tag are
// stuck on the room's wall round its page (they go with its camera); then the last call, the full couch with the last
// line, and the last page rising over it on the song's ending: the slogan, the two ways in, piik.tv on its first hit,
// the fine print, the mark's wink on its second.
// Every frame is a pure function of film time (engine/ENGINE.md).
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, TAU, spring, ring, landSq, hop, blinkAt, spray, hold } from '../S-kit/kit.js';
import { painter, pawn, piika, couch } from '../S-kit/cast.js';
import { ic, box, textW } from '../S-kit/ui.js';
import { home, HOME_K } from './homes.js';
import { shooterPic } from './games.js';
import { floorLamp, LAMP } from './eggs.js';
import { T, B, WHO, BRAND_ONCE, BEAT, EIGHTH } from './story.js';
import { makePage, UIW, UIH } from './page.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, SAY, BIG, sayRight, PAINTER, SPARKS, COUCH_C, frameSvg, blobPath, marker, SAYLOOK, SMALLLOOK, stampK, labelBox } from './look.js';
import { CORNER, CARD_SMALL, TUAN_HEAD, HEAD, camAt, toScreen, ui2w } from './room.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;
const HEADK = 85.8; // a pawn's head centre above its feet, in rig units
const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
/** 1 on every beat of the music (128 BPM, film 0 on a beat), falling to 0 within 0.2 s. */
const beatPulse = t => { const q = ((t % BEAT) + BEAT) % BEAT; return q < 0.2 ? 1 - q / 0.2 : 0; };
export const paperBg = root => box(root, 0, 0, FW, FH, { background: PAPER });
export function dots(svg, id, col = PINK) {
  const defs = svg.querySelector(':scope > defs') || s('defs', {}, svg);
  const pat = s('pattern', { id, width: 14, height: 14, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(18)' }, defs);
  s('circle', { cx: 7, cy: 7, r: 4.2, fill: col }, pat);
  return `url(#${id})`;
}
export const tape = (el, x, y, w, rot) => box(el, x, y, w, 40, { background: YEL, opacity: '0.85', transform: `rotate(${rot}deg)`, mixBlendMode: 'multiply', zIndex: 3 });
/** A taped print card: white margin, the pink plate off register. */
export const printCard = (parent, w, hh) => box(parent, 0, 0, w, hh, { background: PAPER, padding: '8px', borderRadius: '6px', boxShadow: `9px 9px 0 ${MIS}`, transformOrigin: '50% 50%' });
const showSpray = (sp, els, tau, ox, oy, k = 1.3) => els.forEach((e, i) => {
  const q = sp.at(i, tau);
  if (!q || q.o <= 0) { e.style.display = 'none'; return; }
  e.style.display = ''; e.setAttribute('transform', `translate(${f2(ox + q.x)} ${f2(oy + q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * k)})`); e.setAttribute('opacity', f2(q.o));
});
const sparkEls = (svg, n, d = 'M0-12 3-3 12 0 3 3 0 12-3 3-12 0-3-3Z') => Array.from({ length: n }, (_, k) => s('path', { d, fill: SPARKS[k % 3] }, svg));

// ====================================================================================== 6 · watch: four homes
// Four panels in a row, each close on one person and their screen (a face about 135 px tall, so the faces read at
// 360 px wide), his shooter on the four screens. They are in place within a beat and lean in as his aim settles; on
// T.same the headshot lands on the four screens on the same frame and the four cheer on that frame, while 低延迟
// lands over them; from T.homesOut each panel folds into its person's place in the room, where they sit together
// (T.back2, an eighth later).
const PANEL = { w: 442, h: 640, gap: 24, x0: 40, y0: 426 };
/** The part of each home a panel shows (design px): the face above the screen. */
const VIEW = { w: 225, h: 330, x: 107, y: { tuan: -300, dian: -300, yuan: -200, cong: -205 } };
const VK = (PANEL.w - 16) / VIEW.w; // design px to screen px inside a panel
/** The headshot's hold: the screens and the four hold the instant for this long (six frames at 60). */
const HITSTOP = 0.1;
/**
 * The panels' timing (s): each springs in this much after the one before (all four in place well before T.same); each
 * folds this much after the one before and over this long, the last done before T.back2 (an eighth after
 * T.homesOut); the paper behind them goes over this long.
 */
const PANEL_T = { inStep: 0.03, inSpring: [0.7, 3.4], foldStep: 0.015, fold: 0.18, bgOut: 0.2 };
const panelAt = i => [PANEL.x0 + i * (PANEL.w + PANEL.gap) + PANEL.w / 2, PANEL.y0 + PANEL.h / 2];
/** Where each panel comes from: 阿团's desk in the wide room, the three cards in their corners. */
const SOURCE = { tuan: [400, 760, 0.3, 0], dian: [...CORNER.dian.slice(0, 2), CARD_SMALL * 230 / PANEL.w, CORNER.dian[2]], yuan: [...CORNER.yuan.slice(0, 2), CARD_SMALL * 230 / PANEL.w, CORNER.yuan[2]], cong: [...CORNER.cong.slice(0, 2), CARD_SMALL * 230 / PANEL.w, CORNER.cong[2]] };
/** Where each folds into: the person's own head in the wide room (阿团 at his desk, the friends on the couch). */
const TARGET = { tuan: TUAN_HEAD, dian: HEAD('dian'), yuan: HEAD('yuan'), cong: HEAD('cong') };
const FOLD = 0.16; // a panel's scale when it has folded into a head

export function homesScene(film, L) {
  film.scene('homes', T.homesIn - 0.02, T.back2, root => {
    const bg = paperBg(root);
    const bsv = frameSvg(bg);
    s('path', { d: blobPath(1540, 300, 430, 21), fill: dots(bsv, 'fmDotsHomes'), opacity: 0.85 }, bsv);
    s('path', { d: blobPath(300, 980, 330, 22), fill: YEL, opacity: 0.8 }, bsv);
    const panels = WHO.map((who, i) => {
      const el = printCard(root, PANEL.w, PANEL.h);
      const sv = s('svg', { width: PANEL.w - 16, height: PANEL.h - 16, viewBox: `${VIEW.x} ${VIEW.y[who]} ${VIEW.w} ${VIEW.h}`, preserveAspectRatio: 'xMidYMid slice', style: 'display:block;border-radius:3px;overflow:hidden' }, el);
      const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
      const hm = home(Pt, s('g', {}, sv), who, { landscape: true, phones: who === 'cong' });
      const game = shooterPic(hm.dev.screen, hm.dev.sw, hm.dev.sh, L);
      const faceY = (hm.base[1] - HEADK * HOME_K - VIEW.y[who]) * VK + 8 - PANEL.h / 2;
      tape(el, PANEL.w / 2 - 70, -20, 140, [-3, 4, -2, 3][i]);
      return { el, Pt, hm, game, who, sv, faceY };
    });
    // a straight pink line through the four screens at the instant of the headshot
    const top = frameSvg(root, 'pointer-events:none');
    const line = marker(top, '', { w: 8, col: PINK });
    line.el.setAttribute('stroke-dasharray', '0.02 0.012');
    const pops = WHO.map((_, i) => ({ sp: spray(150 + i, 8, { dir: -90, cone: 200, speed: [300, 700], g: 900, drag: 2.2, life: 0.6 }), els: sparkEls(top, 8) }));
    function act(who, i, t, hm) {
      const [bx, by] = hm.base;
      const p = { x: bx, y: by, sy: 1 + 0.012 * Math.sin(TAU * t / 2.1 + i), eyes: 'dot', look: [0, 2.8], mouth: 'smile', mo: 0.5, hands: who === 'yuan' ? { L: [-34, -30], R: [34, -30] } : null, hy: 0, lean: 0 };
      // his aim settles: all four lean in, eyes wide
      if (t >= T.same - 0.45 && t < T.same) {
        const k = E.out3(prog(T.same - 0.45, T.same - 0.2, t));
        p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.5 + 0.4 * k; p.look = [0, 3.4]; p.hy = 5 * k; p.sy *= 1 + 0.03 * k;
      }
      // the headshot, the same for all four on the same frame: up at once, then cheering
      if (t >= T.same) {
        const u = t - T.same, j = bump(t, T.same, 0.4);
        p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 1; p.y -= 40 * j; p.sy = landSq(t, T.same + 0.4, 0.16, 0.3, 4);
        if (who !== 'yuan') p.hands = { L: [-40, -120], R: [40, -120] };
        if (u > 0.4) { p.eyes = 'happy'; p.y -= 16 * Math.abs(Math.sin(u * 12 + i)); p.lean = 5 * Math.sin(u * 15 + i * 2); }
        if (who === 'tuan') { p.crownY = -24 * j; p.crownR = 30 * j; }
      }
      p.blink = t < T.same - 0.45 ? blinkAt(t, [B.watch + 0.45 + i * 0.13]) : 0;
      return p;
    }
    return (lt, t) => {
      const tS = hold(t, T.same, HITSTOP); // the screens and the four hold the headshot's instant
      bg.style.opacity = f2(1 - E.in2(prog(T.homesOut, T.homesOut + PANEL_T.bgOut, t)));
      panels.forEach((pn, i) => {
        const { el, hm, game, who, Pt, faceY } = pn;
        const [x1, y1] = panelAt(i), [x0, y0, s0, r0] = SOURCE[who], [tx, ty] = TARGET[who];
        const inK = spring(t - (T.homesIn + i * PANEL_T.inStep), ...PANEL_T.inSpring);
        const f0 = T.homesOut + i * PANEL_T.foldStep, fold = E.io2(prog(f0, f0 + PANEL_T.fold, t));
        let x = lerp(x0, x1, inK), y = lerp(y0, y1, inK), sc = lerp(s0, 1, inK), rot = lerp(r0, [-1.5, 1, -1, 1.5][i], inK);
        if (fold > 0) { sc = lerp(1, FOLD, fold); x = lerp(x1, tx, fold); y = lerp(y1, ty - faceY * FOLD, fold); rot = lerp(rot, 0, fold); }
        el.style.left = f2(x - PANEL.w / 2) + 'px'; el.style.top = f2(y - PANEL.h / 2) + 'px';
        el.style.transform = `rotate(${f2(rot)}deg) scale(${f2(Math.max(0.01, sc))})`;
        el.style.opacity = f2(1 - clamp((fold - 0.75) / 0.25));
        game.set(tS, t);
        hm.pawn.set(act(who, i, tS, hm));
        Pt.setBoil(t);
        const [px, py] = panelAt(i);
        showSpray(pops[i].sp, pops[i].els, t - T.same - HITSTOP, px, py - 150, 1.2);
      });
      const y = PANEL.y0 + PANEL.h * 0.64;
      line.el.setAttribute('d', `M${PANEL.x0 - 10} ${y}H${PANEL.x0 + 4 * PANEL.w + 3 * PANEL.gap + 10}`);
      line.draw(tS, T.same, 0.05, T.homesOut);
    };
  }, 20, [T.homesIn - 0.02, T.homesOut]);
}

// ====================================================================================== 12 · the list: every function round the page
/**
 * Each function's glyph, in the order of L.small.features (strings.js keeps the words; a chip added there takes its
 * glyph here): the product's own icons where it has one (ui.js), else a line glyph drawn in the same hand (GLYPH, on
 * the same 24-unit box).
 */
const FEATURE_GLYPHS = ['cast', 'mic', 'chat', 'bolt', 'grid', 'phone', 'play', 'pad', 'danmaku', 'file'];
const GLYPH = {
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>',
  danmaku: '<path d="M3 6.5h11M8 12h13M3 17.5h8"/><path d="M17 6.5h3M15 17.5h3"/>',
  play: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M10 8v5l4.5-2.5Z"/><path d="M8 21h8"/>',
  pad: '<path d="M7 8h10a5 5 0 0 1 0 10c-1.6 0-2.6-1-3.4-2h-3.2c-.8 1-1.8 2-3.4 2A5 5 0 0 1 7 8Z"/><path d="M7.5 11v4M5.5 13h4M16 12h.01M18 14h.01"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18.5h2"/><circle cx="12" cy="9.5" r="2.2" fill="currentColor" stroke="none"/>',
  bolt: '<path d="M13.5 2 4 14h7l-1.5 8L19 10h-7Z"/>',
  // (the last page's two usage rows: a laptop with a phone beside it)
  devices: '<path d="M3 5h11a1 1 0 0 1 1 1v8H2V6a1 1 0 0 1 1-1Z"/><path d="M1 17.5h15"/><rect x="17.5" y="8" width="5" height="13" rx="1.2"/><path d="M19.6 18.6h.8"/>',
};
/** A glyph as an inline svg (the product's icon of that name, or GLYPH's). */
function glyph(name, size, color = BLUE, sw = 2.3) {
  if (!GLYPH[name]) return ic(name, { size, color, sw });
  const el = s('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: color, 'stroke-width': sw, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  Object.assign(el.style, { flex: 'none', display: 'block', color });
  el.innerHTML = GLYPH[name];
  return el;
}
/**
 * The chips (screen px at the row's camera): a chip's type size (a pillar's), its glyph to the type, its padding, the
 * gap between two; the zones they fill in turn, a sweep clockwise round the page alone on the frame: the pillars in a
 * row over it (top: its height over the page's top right corner, clear of the price tag's tape and string there),
 * right of the line as it lands at its biggest (look.js BIG; its left end clear of the line's slab by `clear`), a
 * column right of the page and one left of it under the line (side: their top under the tag's place, their foot the
 * page's), a row under the page between them (bottom: the gap between its chips); how many each zone takes (zones:
 * top, right, bottom; the left takes the rest); the frame's margin. A chip's tilt alternates (tilt, deg).
 */
const CHIP = { size: 40, pillar: 52, glyph: 0.92, padX: 0.5, padT: 0.14, padB: 0.36, gap: 26, tilt: 2.4 };
const LIST = { top: 92, clear: 30, side: { top: 250 }, bottom: { gap: 120 }, zones: [3, 3, 2], margin: 30 };
/**
 * The ¥0 tag (screen px): pinned by its string on the page's top right corner and hanging under it like a shop's
 * price tag, slapped on with the film's stamp; its body (a tag with a cut end and a hole), its offset from the pin, its
 * tilt, the price's size; the yellow of a sale sticker with the pink plate.
 */
const TAG = { w: 236, h: 132, cut: 40, hole: 13, at: [150, 96], tilt: 14, size: 108 };
/** [x, y] turned by deg. */
const turnBy = ([x, y], deg) => { const a = (deg * Math.PI) / 180; return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]; };
export function listScene(film, L) {
  const feats = L.small.features;
  if (feats.length !== T.chips.length || feats.length !== FEATURE_GLYPHS.length) throw new Error(`list: ${feats.length} chips, ${T.chips.length} beats, ${FEATURE_GLYPHS.length} glyphs`);
  film.scene('list', B.list, B.last, root => {
    // the page's corners on the frame at the row's camera, once it has settled (its foot: the lower, left corner)
    const rest = camAt(B.last - 0.01), on = (x, y) => toScreen(rest, x, y);
    const [pl, pt] = on(...ui2w(0, 0)), [pr] = on(...ui2w(UIW, 0)), [, pb] = on(...ui2w(0, UIH));
    const corner = on(...ui2w(UIW, 0));
    const toWorld = ([x, y]) => [(x - rest.ox) / rest.z + rest.fx, (y - rest.oy) / rest.z + rest.fy];
    // the chips: built, measured and laid out in their zones
    const [pcx, pcy] = [(pl + pr) / 2, (pt + pb) / 2];
    const [pillars, nRight, nBottom] = LIST.zones, nLeft = feats.length - pillars - nRight - nBottom;
    const wAt = (i, z) => textW(feats[i], `400 ${z}px ${F.say}`) + z * (CHIP.glyph + 0.3 + 2 * CHIP.padX);
    // (the line lands big over the wall, then settles into its corner: the pillars stand clear of it at its biggest)
    const saidRight = sayRight(Math.max(...L.say.allInOne.split('\n').map(r => textW(r, `400 ${SAY.size}px ${F.say}`))), BIG.k);
    const x0 = Math.max(pl, saidRight + LIST.clear), x1 = FW - LIST.margin;
    // (longer words than the row holds set the pillars smaller)
    const pillarW = Array.from({ length: pillars }, (_, i) => wAt(i, CHIP.pillar)).reduce((a, b) => a + b, 0);
    const pillar = CHIP.pillar * Math.min(1, (x1 - x0 - CHIP.gap * (pillars - 1)) / pillarW);
    const sizeOf = i => (i < pillars ? pillar : CHIP.size), wOf = i => wAt(i, sizeOf(i));
    const spots = [];
    // (the pillars: a row over the page, from clear of the line's corner to the frame's margin, spread evenly)
    {
      const ws = Array.from({ length: pillars }, (_, i) => wOf(i)), sum = ws.reduce((a, b) => a + b, 0);
      const gap = Math.max(CHIP.gap, (x1 - x0 - sum) / (pillars + 1));
      let x = x0 + (x1 - x0 - sum - gap * (pillars - 1)) / 2;
      ws.forEach(w => { spots.push([x + w / 2, corner[1] - LIST.top]); x += w + gap; });
    }
    // (the column right of the page: from under the tag's place down to the page's foot)
    const y0 = pt + LIST.side.top;
    for (let k = 0; k < nRight; k++) spots.push([(pr + FW) / 2, y0 + (k + 0.5) * (pb - y0) / nRight]);
    // (the row under the page, right to left, centred on it)
    {
      const ws = Array.from({ length: nBottom }, (_, k) => wOf(pillars + nRight + k)), gap = LIST.bottom.gap;
      let x = (pl + pr) / 2 + (ws.reduce((a, b) => a + b, 0) + gap * (nBottom - 1)) / 2;
      ws.forEach(w => { spots.push([x - w / 2, (pb + FH) / 2]); x -= w + gap; });
    }
    // (the column left of the page, under the line, from the page's foot up)
    for (let k = 0; k < nLeft; k++) spots.push([pl / 2, pb - (k + 0.5) * (pb - y0) / nLeft]);
    const chips = feats.map((txt, i) => {
      const z = sizeOf(i), el = h('div', {}, root);
      Object.assign(el.style, { position: 'absolute', display: 'flex', alignItems: 'center', gap: f2(0.3 * z) + 'px', font: `400 ${z}px ${F.say}`, lineHeight: '1.06', color: BLUE, whiteSpace: 'nowrap', textShadow: `3px 3px 0 ${MIS}`, transformOrigin: '50% 50%' });
      labelBox(el, { bg: i < pillars ? YEL : PAPER, pad: `${f2(CHIP.padT * z)}px ${f2(CHIP.padX * z)}px ${f2(CHIP.padB * z)}px` });
      el.appendChild(glyph(FEATURE_GLYPHS[i], Math.round(CHIP.glyph * z)));
      h('span', { text: txt }, el);
      const dx0 = spots[i][0] - pcx, dy0 = spots[i][1] - pcy, dist = Math.hypot(dx0, dy0) || 1;
      const baseShadow = `7px 6px 0 ${MIS}`;
      return { el, at: toWorld(spots[i]), spot: spots[i], dir: [dx0 / dist, dy0 / dist], tilt: (i % 2 ? 1 : -1) * CHIP.tilt * (i < pillars ? 0.6 : 1), baseShadow, pillar: i < pillars };
    });
    // the price tag on its string from the page's corner, plus top-left stacked-gear Piika during sweep
    const tsv = frameSvg(root, 'pointer-events:none');
    const leader = s('line', { stroke: PINK, 'stroke-width': 4, 'stroke-dasharray': '10 9', 'stroke-linecap': 'round', opacity: 0.68 }, tsv);
    const cornerAnchor = s('g', {}, tsv);
    s('path', { d: blobPath(242, 178, 168, 31), fill: dots(tsv, 'fmDotsListCorner', PINK), opacity: 0.34 }, cornerAnchor);
    s('path', { d: blobPath(236, 198, 118, 37), fill: YEL, opacity: 0.24 }, cornerAnchor);
    const pkRig = s('g', {}, cornerAnchor);
    const backGearG = s('g', {}, pkRig);
    const PtC = painter(tsv, 'riso', { ...PAINTER, paper: PAPER });
    const cornerPk = piika(PtC, s('g', {}, pkRig), { k: 1, body: PAPER });
    const frontGearG = s('g', {}, pkRig);
    const makeGear = (parent, x, y, rot, build) => {
      const slot = s('g', { transform: `translate(${x} ${y}) rotate(${rot})` }, parent);
      const popG = s('g', {}, slot);
      build(popG);
      return popG;
    };
    const gear = [];
    // 0: 屏幕共享 (mini yellow display with cast waves, upper left)
    gear[0] = makeGear(frontGearG, -108, -248, -14, g => {
      s('rect', { x: -32, y: -22, width: 64, height: 44, rx: 9, fill: MIS, transform: 'translate(5 5)' }, g);
      s('rect', { x: -32, y: -22, width: 64, height: 44, rx: 9, fill: YEL, stroke: BLUE, 'stroke-width': 6 }, g);
      s('path', { d: 'M-20 12a12 12 0 0 1 12-12M-20 4a20 20 0 0 1 20 20', fill: 'none', stroke: BLUE, 'stroke-width': 5, 'stroke-linecap': 'round', transform: 'translate(2 -6) scale(0.7)' }, g);
      s('circle', { cx: -12, cy: 10, r: 4, fill: BLUE }, g);
    });
    // 1: 房间语音 (chunky live-green headphones wrapping Piika's body)
    gear[1] = makeGear(frontGearG, 0, -126, 0, g => {
      s('path', { d: 'M-130 -24 C-130 -150 130 -150 130 -24', fill: 'none', stroke: '#2FA66A', 'stroke-width': 16, 'stroke-linecap': 'round' }, g);
      s('path', { d: 'M-130 -24 C-130 -150 130 -150 130 -24', fill: 'none', stroke: BLUE, 'stroke-width': 5, 'stroke-linecap': 'round', opacity: 0.45 }, g);
      for (const sx of [-134, 134]) {
        s('rect', { x: sx - 20, y: -38, width: 40, height: 76, rx: 18, fill: '#2FA66A', stroke: BLUE, 'stroke-width': 7 }, g);
        s('rect', { x: sx - 8, y: -20, width: 16, height: 40, rx: 8, fill: '#9EF0C3', opacity: 0.7 }, g);
      }
      s('path', { d: 'M132 22 Q128 56 96 62', fill: 'none', stroke: BLUE, 'stroke-width': 7, 'stroke-linecap': 'round' }, g);
      s('circle', { cx: 92, cy: 62, r: 9, fill: '#2FA66A', stroke: BLUE, 'stroke-width': 4 }, g);
    });
    // 2: 聊天 (cute white/pink speech bubble, upper right)
    gear[2] = makeGear(frontGearG, 150, -206, 10, g => {
      const d = 'M-38 -24 H34 A12 12 0 0 1 46 -12 V10 A12 12 0 0 1 34 22 H-10 L-28 38 L-24 22 H-38 A12 12 0 0 1 -50 10 V-12 A12 12 0 0 1 -38 -24 Z';
      s('path', { d, fill: MIS, transform: 'translate(5 5)' }, g);
      s('path', { d, fill: PAPER, stroke: BLUE, 'stroke-width': 6, 'stroke-linejoin': 'round' }, g);
      for (const cx of [-20, 0, 20]) s('circle', { cx, cy: -1, r: 5.5, fill: cx === 0 ? PINK : BLUE }, g);
    });
    // 3: 低延迟分享 (bold yellow lightning bolt bursting off left cheek)
    gear[3] = makeGear(frontGearG, -172, -138, -16, g => {
      const d = 'M6 -42 L-24 2 H-2 L-10 42 L26 -4 H4 Z';
      s('path', { d, fill: MIS, transform: 'translate(5 5)' }, g);
      s('path', { d, fill: YEL, stroke: BLUE, 'stroke-width': 6, 'stroke-linejoin': 'round' }, g);
    });
    // 4: 多人同时分享 (mini 2x2 colorful tile cluster peeking behind upper-left shoulder)
    gear[4] = makeGear(backGearG, -152, -198, -16, g => {
      s('rect', { x: -40, y: -30, width: 80, height: 60, rx: 10, fill: PAPER, stroke: BLUE, 'stroke-width': 6 }, g);
      [['#3CC47C', -31, -21], ['#3FA9FF', 3, -21], ['#A77CF2', -31, 3], ['#FF9440', 3, 3]].forEach(([col, x, y]) => {
        s('rect', { x, y, width: 28, height: 18, rx: 4, fill: col, stroke: BLUE, 'stroke-width': 3 }, g);
      });
    });
    // 5: 手机开播 (upright pink phone with tiny camera dot, right side)
    gear[5] = makeGear(frontGearG, 174, -92, 14, g => {
      s('rect', { x: -24, y: -42, width: 48, height: 84, rx: 11, fill: MIS, transform: 'translate(5 5)' }, g);
      s('rect', { x: -24, y: -42, width: 48, height: 84, rx: 11, fill: PINK, stroke: BLUE, 'stroke-width': 6 }, g);
      s('rect', { x: -16, y: -30, width: 32, height: 54, rx: 5, fill: '#FFD27A' }, g);
      s('rect', { x: -16, y: -4, width: 32, height: 28, rx: 4, fill: '#6D8FD4' }, g);
      s('circle', { cx: 0, cy: -36, r: 3.5, fill: BLUE }, g);
      s('rect', { x: -7, y: 31, width: 14, height: 4, rx: 2, fill: BLUE }, g);
    });
    // 6: 同步观看 (cute striped popcorn bucket tucked at lower-right foot)
    gear[6] = makeGear(frontGearG, 140, -14, 10, g => {
      for (const [cx, cy, r] of [[-16, -24, 12], [0, -30, 14], [16, -23, 12], [-8, -18, 11], [10, -17, 11]]) {
        s('circle', { cx, cy, r, fill: YEL, stroke: BLUE, 'stroke-width': 5 }, g);
      }
      s('path', { d: 'M-26 -16 H26 L18 28 H-18 Z', fill: PAPER, stroke: BLUE, 'stroke-width': 6, 'stroke-linejoin': 'round' }, g);
      s('path', { d: 'M-11 -14 L-8 26 M8 -14 L6 26', stroke: PINK, 'stroke-width': 8, 'stroke-linecap': 'butt' }, g);
      s('path', { d: 'M-26 -16 H26 L18 28 H-18 Z', fill: 'none', stroke: BLUE, 'stroke-width': 6, 'stroke-linejoin': 'round' }, g);
    });
    // 7: 远程控制 (purple gamepad peeking on lower left)
    gear[7] = makeGear(frontGearG, -158, -32, -18, g => {
      const d = 'M-24 -22 H24 A20 20 0 0 1 42 4 L38 18 A12 12 0 0 1 18 22 L10 12 H-10 L-18 22 A12 12 0 0 1 -38 18 L-42 4 A20 20 0 0 1 -24 -22 Z';
      s('path', { d, fill: MIS, transform: 'translate(5 5)' }, g);
      s('path', { d, fill: '#A77CF2', stroke: BLUE, 'stroke-width': 6, 'stroke-linejoin': 'round' }, g);
      s('path', { d: 'M-22 -4 H-10 M-16 -10 V2', stroke: PAPER, 'stroke-width': 5, 'stroke-linecap': 'round' }, g);
      s('circle', { cx: 14, cy: -8, r: 4.5, fill: YEL }, g);
      s('circle', { cx: 24, cy: 0, r: 4.5, fill: PINK }, g);
    });
    // 8: 弹幕 (floating colorful danmaku pill ribbons across top of antenna)
    gear[8] = makeGear(frontGearG, 4, -278, -5, g => {
      s('rect', { x: -72, y: -12, width: 66, height: 18, rx: 9, fill: PINK, stroke: BLUE, 'stroke-width': 5 }, g);
      s('rect', { x: 10, y: -22, width: 76, height: 18, rx: 9, fill: BLUE, stroke: PAPER, 'stroke-width': 4 }, g);
      s('rect', { x: -16, y: 12, width: 54, height: 14, rx: 7, fill: YEL, stroke: BLUE, 'stroke-width': 4 }, g);
    });
    // 9: 传文件 (golden folder badge with green checkmark behind upper-right shoulder)
    gear[9] = makeGear(backGearG, 98, -256, 16, g => {
      s('path', { d: 'M-30 -20 H-6 L2 -10 H32 A8 8 0 0 1 40 -2 V26 A8 8 0 0 1 32 34 H-30 A8 8 0 0 1 -38 26 V-12 A8 8 0 0 1 -30 -20 Z', fill: '#FFE14D', stroke: BLUE, 'stroke-width': 6, 'stroke-linejoin': 'round' }, g);
      s('circle', { cx: 28, cy: -10, r: 15, fill: '#2FA66A', stroke: BLUE, 'stroke-width': 5 }, g);
      s('path', { d: 'M21 -10 L26 -5 L35 -15', fill: 'none', stroke: PAPER, 'stroke-width': 5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g);
    });
    const pin = toWorld(corner);
    const string = s('path', { d: '', fill: 'none', stroke: BLUE, 'stroke-width': 4, 'stroke-linecap': 'round' }, tsv);
    const tag = s('g', {}, tsv);
    const { w: tw, h: th, cut } = TAG;
    const body = `M${-tw / 2 + cut} ${-th / 2}H${tw / 2}V${th / 2}H${-tw / 2 + cut}L${-tw / 2} 0Z`;
    s('path', { d: body, fill: MIS, transform: 'translate(9 8)' }, tag);
    s('path', { d: body, fill: YEL, stroke: BLUE, 'stroke-width': 5, 'stroke-linejoin': 'round' }, tag);
    s('circle', { cx: -tw / 2 + cut * 0.62, cy: 0, r: TAG.hole, fill: PAPER, stroke: BLUE, 'stroke-width': 4 }, tag);
    const priceAt = { 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-family': F.brand, 'font-weight': 900, 'font-size': TAG.size, text: L.say.price };
    s('text', { ...priceAt, x: cut / 2 + 6, y: 6, fill: MIS }, tag);
    s('text', { ...priceAt, x: cut / 2, y: 0, fill: BLUE }, tag);
    const tape = s('rect', { x: -34, y: -14, width: 68, height: 28, fill: YEL, opacity: 0.85, style: 'mix-blend-mode:multiply' }, tsv);
    return (lt, t) => {
      const c = camAt(t), k = c.z / rest.z;
      const inSweep = t < T.allSay;
      const active = inSweep ? T.chips.filter(x => t >= x).length - 1 : -1;
      chips.forEach((ch, i) => {
        const q = t - T.chips[i];
        ch.el.style.display = q >= 0 ? 'flex' : 'none';
        if (q < 0) return;
        const [x, y] = toScreen(c, ...ch.at);
        const slide = 26 * (1 - E.out3(clamp(q / 0.22)));
        const fade = clamp(q / 0.06);
        const sc = 0.82 + 0.18 * spring(q, 0.56, 4.4);
        const isAct = i === active;
        const pulse = isAct ? 1.06 : 1;
        ch.el.style.left = f2(x - ch.dir[0] * slide) + 'px';
        ch.el.style.top = f2(y - ch.dir[1] * slide) + 'px';
        ch.el.style.opacity = f2(fade);
        ch.el.style.boxShadow = isAct ? `0 0 0 4px ${ch.pillar ? BLUE : YEL}, ${ch.baseShadow}` : ch.baseShadow;
        ch.el.style.transform = `translate(-50%,-50%) rotate(${f2(ch.tilt)}deg) scale(${f2(k * sc * pulse)})`;
      });
      // subtle short dashed leader from active chip toward room page edge
      if (active >= 0) {
        const ch = chips[active], [sx, sy] = toScreen(c, ...ch.at);
        const [cx2, cy2] = toScreen(c, ...toWorld([pcx, pcy]));
        const vx = cx2 - sx, vy = cy2 - sy, len = Math.hypot(vx, vy) || 1;
        const d0 = 96, d1 = Math.min(len - 230, d0 + 68);
        leader.style.display = d1 > d0 ? '' : 'none';
        if (d1 > d0) {
          leader.setAttribute('x1', f2(sx + (vx / len) * d0));
          leader.setAttribute('y1', f2(sy + (vy / len) * d0));
          leader.setAttribute('x2', f2(sx + (vx / len) * d1));
          leader.setAttribute('y2', f2(sy + (vy / len) * d1));
        }
      } else {
        leader.style.display = 'none';
      }
      // top-left stacked-gear Piika fading out cleanly right before T.allSay
      const caOut = E.in2(prog(T.allSay - 0.14, T.allSay, t));
      const caOn = caOut < 1;
      cornerAnchor.style.display = caOn ? '' : 'none';
      if (caOn) {
        PtC.setBoil(t);
        const caS = 1 - 0.18 * caOut;
        cornerAnchor.setAttribute('opacity', f2(1 - caOut));
        cornerAnchor.setAttribute('transform', `translate(245 190) scale(${f2(caS)}) translate(-245 -190)`);
        const hitT = active >= 0 ? T.chips[active] : B.list;
        const hopQ = active >= 0 ? Math.max(0, ring(t, hitT, 1, 0.42, 4.5)) : 0;
        const look = active >= 0 ? [clamp((chips[active].spot[0] - 240) / 170, -10, 10), clamp((chips[active].spot[1] - 200) / 170, -6, 6)] : [4, 2];
        const enterK = spring(t - B.list, 0.62, 3.6);
        const pkX = 248, pkY = 304 - 16 * hopQ + 28 * (1 - enterK), pkS = 0.84 * (0.7 + 0.3 * enterK);
        const pkR = (active >= 0 ? 4 * hopQ : 0) + 1.5 * Math.sin(t * 5);
        pkRig.setAttribute('transform', `translate(${f2(pkX)} ${f2(pkY)}) rotate(${f2(pkR)}) scale(${f2(pkS)})`);
        // valid cast.js piika eye kinds: dot | happy | closed | wink | squeeze | wide (no 'spark'!)
        const pkEyes = active >= 9 ? 'wink' : active >= 7 ? 'happy' : active >= 3 ? 'wide' : 'dot';
        cornerPk.set({
          show: true,
          x: 0,
          y: 0,
          s: 1,
          sy: 1 + 0.06 * hopQ + 0.02 * Math.sin(t * 5),
          eyes: pkEyes,
          mouth: active >= 3 ? 'grin' : 'smile',
          mo: active >= 3 ? 1 : 0.72,
          look,
          antenna: 6 * Math.sin(t * 6) + 14 * hopQ,
          spark: active >= 8 ? 1 : 0,
        });
        gear.forEach((gEl, i) => {
          const pq = t - T.chips[i];
          gEl.style.display = pq >= 0 ? '' : 'none';
          if (pq < 0) return;
          const gs = 0.35 + 0.65 * spring(pq, 0.44, 5.2);
          const kick = i === active ? 1.08 : 1;
          gEl.setAttribute('transform', `scale(${f2(gs * kick)})`);
        });
      }
      // the tag: slapped on with the stamp, swinging once on its string to rest
      const q = t - T.price, shown = q >= 0;
      tag.style.display = string.style.display = tape.style.display = shown ? '' : 'none';
      if (!shown) return;
      // (it swings about its pin like a pendulum, once, and rests; its string from the pin to its hole)
      const [px, py] = toScreen(c, ...pin), swing = 10 * ring(t, T.price + 0.05, 1, 0.3, 1.6), kt = stampK(q);
      const [cx, cy] = turnBy(TAG.at, swing), [hx, hy] = turnBy([(-tw / 2 + cut * 0.62) * kt, 0], TAG.tilt + swing);
      tag.setAttribute('transform', `translate(${f2(px + cx)} ${f2(py + cy)}) rotate(${f2(TAG.tilt + swing)}) scale(${f2(kt)})`);
      string.setAttribute('d', `M${f2(px)} ${f2(py)}Q${f2(px + (cx + hx) / 2 - 18)} ${f2(py + (cy + hy) / 2 - 4)} ${f2(px + cx + hx)} ${f2(py + cy + hy)}`);
      tape.setAttribute('transform', `translate(${f2(px)} ${f2(py)}) rotate(-28)`);
    };
  }, 16);
}

// ====================================================================================== 13–14 · the last call and the last page
// the last call's couch across the bottom of the frame, everyone on it; Piika on its right arm, then on the last page:
// its scales, and its feet (screen px)
const LC = { x0: 200, x1: 1760, seatY: 968, k: 2.6, seats: [400, 650, 900, 1150, 1400] };
const LAMP_AT = [104, 1036], LAMP_OFF = T.lastSay + 3 * BEAT; // the lamp's foot; when its light goes out
const LAST_WHO = ['tuan', 'dian', 'yuan', 'cong', 'late'];
const LATE_C = '#FF7EB6';
const PKS = [1.4, 2.55];
const PK2 = [LC.x1 - 52, LC.seatY - 92];
const END_ROT = -7;
/**
 * The last page (screen px), the whole frame: it rises over the couch on the downbeat (PAGE_IN: its spring; how far it
 * runs on below the frame, so that the spring's overshoot never shows its foot; its printed top edge, the blue line and
 * the pink plate over it, which comes to rest just above the frame); the
 * words in a column at the left (COL: its left edge; the eyebrow's top; the slogan's rows, their size and gap; the
 * site's pill; the two usage rows, each with its glyph; the fine print), Piika big at the right (PEND: its feet) in
 * front of the yellow field.
 */
const PAGE_IN = { spring: [0.6, 3.0], run: 160, edge: 21 };
const COL = { x: 118, eyebrow: 92, slogan: { y: 206, size: 156, gap: 178 }, site: { y: 600, h: 122, size: 90 }, uses: { y: [778, 862], size: 42, glyph: 54 }, fine: { y: 956, size: 30 } };
const PEND = [1472, 922];
/** Piika's body centre above its feet, in its own units (cast.js: the body box from 78 to 260, the feet at 292). */
const BODY_C = 123;
/** Its hops on the last page: this long in the air, this high (screen px), each landing on its beat (T.endHops). */
const HOP = { air: 0.26, lift: 80 };
/**
 * Its jump from the couch's arm onto the page: it leaves as the page rises and lands on the first hop's beat; this
 * long in the air, this high (screen px).
 */
const JUMP = { air: 0.4, lift: 300 };
// ---------------------------------------------------------------- the mascot's standard gesture
// site/assets/brand-motion.css, the one-shot presentation (`is-once`, 1.6 s, every animation `both`): both eyes open,
// the antenna's sway, the eye closes into the wink, two gold sparks fly out and are gone; the wink stays, the mark's
// identity. The mark's 32-unit box is Piika's body box at a tenth (cast.js draws the brand geometry ×10). Keyframes are
// [percent, value]; every segment eases with its property's timing function, as CSS does.
/** CSS cubic-bezier(x1, y1, x2, y2) as a function of progress. */
function bezier(x1, y1, x2, y2) {
  const at = (a, b, u) => 3 * a * u * (1 - u) * (1 - u) + 3 * b * u * u * (1 - u) + u * u * u;
  return x => {
    if (x <= 0 || x >= 1) return x <= 0 ? 0 : 1;
    let lo = 0, hi = 1, u = x;
    for (let i = 0; i < 30; i++) { u = (lo + hi) / 2; if (at(x1, x2, u) < x) lo = u; else hi = u; }
    return at(y1, y2, u);
  };
}
const EASE_IO = bezier(0.42, 0, 0.58, 1), EASE_SPARK = bezier(0.3, 1.45, 0.45, 1);
/** The value of keyframes kf ([[percent, v], ...], v a number or an array) at progress u (0..1). */
function keyAt(kf, u, ease) {
  const pc = u * 100;
  for (let i = 1; i < kf.length; i++) {
    const [p1, v1] = kf[i], [p0, v0] = kf[i - 1];
    if (pc <= p1) {
      const q = ease((pc - p0) / (p1 - p0));
      return Array.isArray(v0) ? v0.map((a, k) => lerp(a, v1[k], q)) : lerp(v0, v1, q);
    }
  }
  return kf[kf.length - 1][1];
}
const BRAND = {
  dur: BRAND_ONCE, altDelay: 0.045,
  antenna: [[0, 0], [8, 0], [13, -10], [18, 8], [23, -10], [30, 0], [100, 0]],
  eye: [[0, [1, 1]], [34, [1, 1]], [38, [0, 0.15]], [100, [0, 0.15]]],
  wink: [[0, [0, 1]], [34, [0, 1]], [38, [1, 1]], [44, [1, 0]], [100, [1, 0]]],
  spark: [[0, [0, -1, 2, 0.12, -20]], [42, [0, -1, 2, 0.12, -20]], [48, [1, 0, 0, 0.85, 0]], [60, [0.9, 5, -5, 1, 18]], [74, [0.35, 9, -9, 0.55, 34]], [82, [0, 12, -12, 0.2, 48]], [100, [0, 12, -12, 0.2, 48]]],
  sparkAlt: [[0, [0, -1, -1, 0.12, 18]], [42, [0, -1, -1, 0.12, 18]], [48, [0.95, 0, 0, 0.75, 0]], [60, [0.8, 4, 4, 0.95, -16]], [74, [0.3, 8, 8, 0.5, -30]], [82, [0, 11, 11, 0.18, -42]], [100, [0, 11, 11, 0.18, -42]]],
  sparkD: ['m26.5 6.5 .75 1.75 1.75.75-1.75.75-.75 1.75-.75-1.75-1.75-.75 1.75-.75.75-1.75Z', 'm27.2 12.2 .45 1.05 1.05.45-1.05.45-.45 1.05-.45-1.05-1.05-.45 1.05-.45.45-1.05Z'],
  sparkC: [[26.5, 9], [27.2, 13.7]],
};
/** The gesture at film time t: once from T.brandOnce (its wink on T.wink); before it the face is its start, after it its end. */
function brandAt(t) {
  const u = d => clamp((t - T.brandOnce - d) / BRAND.dur);
  return {
    antenna: keyAt(BRAND.antenna, u(0), EASE_IO),
    eye: keyAt(BRAND.eye, u(0), EASE_IO),
    wink: keyAt(BRAND.wink, u(0), EASE_IO),
    sparks: [keyAt(BRAND.spark, u(0), EASE_SPARK), keyAt(BRAND.sparkAlt, u(BRAND.altDelay), EASE_SPARK)],
  };
}
/** A row popping in: up from small with the film's stamp kick, its opacity with it. */
const popIn = (el, q) => { el.style.opacity = f2(clamp(q / 0.08)); el.style.transform = `scale(${f2(stampK(q))})`; };
export function endScene(film, L) {
  film.scene('end', B.last, B.done + 1, root => {
    paperBg(root);
    const fx0 = frameSvg(root);
    s('path', { d: blobPath(1000, 760, 560, 81), fill: YEL, opacity: 0.8 }, fx0);
    s('path', { d: blobPath(1700, 170, 300, 82), fill: dots(fx0, 'fmDotsEnd'), opacity: 0.85 }, fx0);
    // the full couch across the bottom: everyone pops on in a lively cascade doing their own thing, under the
    // real room page (makePage, 4 live tiles) shrunk onto the living-room wall; Piika on the right arm
    const last = h('div', { class: 'abs' }, root);
    const WALL = { x: 918, y: 56, s: 0.43, rot: 2.2 };
    const wallHost = h('div', { class: 'abs' }, last);
    Object.assign(wallHost.style, { left: '0px', top: '0px', width: UIW + 'px', height: UIH + 'px', transformOrigin: '0 0', pointerEvents: 'none' });
    box(wallHost, 26, 24, UIW, UIH, { borderRadius: '30px', background: PINK, opacity: '0.9' });
    const wallPg = makePage(wallHost, F, L, { live: [-1, 0] });
    box(wallHost, -38, -26, 200, 56, { background: YEL, opacity: '0.82', transform: 'rotate(-10deg)', zIndex: 6, mixBlendMode: 'multiply' });
    box(wallHost, UIW - 154, -28, 200, 56, { background: YEL, opacity: '0.82', transform: 'rotate(8deg)', zIndex: 6, mixBlendMode: 'multiply' });
    const lsv = frameSvg(last);
    const Pl = painter(lsv, 'riso', { ...PAINTER, paper: PAPER });
    // miniature hanging ¥0 price tag matching listScene's TAG, pinned to the wall screen's top-right corner
    const mwString = s('path', { d: '', fill: 'none', stroke: BLUE, 'stroke-width': 3.5, 'stroke-linecap': 'round' }, lsv);
    const mwTag = s('g', {}, lsv);
    const MW_TAG = { w: 108, h: 60, cut: 18, hole: 6, at: [58, 42], tilt: 14, size: 46 };
    {
      const { w: tw, h: th, cut } = MW_TAG;
      const body = `M${-tw / 2 + cut} ${-th / 2}H${tw / 2}V${th / 2}H${-tw / 2 + cut}L${-tw / 2} 0Z`;
      s('path', { d: body, fill: MIS, transform: 'translate(5 4)' }, mwTag);
      s('path', { d: body, fill: YEL, stroke: BLUE, 'stroke-width': 4, 'stroke-linejoin': 'round' }, mwTag);
      s('circle', { cx: -tw / 2 + cut * 0.62, cy: 0, r: MW_TAG.hole, fill: PAPER, stroke: BLUE, 'stroke-width': 3 }, mwTag);
      const pAt = { 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-family': F.brand, 'font-weight': 900, 'font-size': MW_TAG.size, text: L.say.price };
      s('text', { ...pAt, x: cut / 2 + 3, y: 3, fill: MIS }, mwTag);
      s('text', { ...pAt, x: cut / 2, y: 0, fill: BLUE }, mwTag);
    }
    const mwTape = s('rect', { x: -20, y: -9, width: 40, height: 18, fill: YEL, opacity: 0.85, style: 'mix-blend-mode:multiply' }, lsv);

    // floating living-room doodles between couch and wall screen
    const partyFx = s('g', {}, lsv);
    const noteEl = s('g', {}, partyFx);
    s('path', { d: 'M0 24V-26L26 -34V16', fill: 'none', stroke: PINK, 'stroke-width': 7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, noteEl);
    s('circle', { cx: -9, cy: 26, r: 10, fill: PINK }, noteEl);
    s('circle', { cx: 17, cy: 18, r: 10, fill: PINK }, noteEl);
    const fxSpark1 = s('path', { d: 'M0-22 6-6 22 0 6 6 0 22-6 6-22 0-6-6Z', fill: YEL, stroke: BLUE, 'stroke-width': 3.5, 'stroke-linejoin': 'round' }, partyFx);
    const fxSpark2 = s('path', { d: 'M0-16 4.5-4.5 16 0 4.5 4.5 0 16-4.5 4.5-16 0-4.5-4.5Z', fill: PINK, stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, partyFx);
    const fxHeart = s('path', { d: 'M0 14C-20 0-20-18-8-18C-3-18 0-12 0-12C0-12 3-18 8-18C20-18 20 0 0 14Z', fill: PINK, stroke: BLUE, 'stroke-width': 3, 'stroke-linejoin': 'round' }, partyFx);
    const fxPlane = s('g', {}, partyFx);
    s('path', { d: 'M-22 6 24-12 4 16Z', fill: MIS, transform: 'translate(4 4)' }, fxPlane);
    s('path', { d: 'M-22 6 24-12 4 16Z', fill: PAPER, stroke: BLUE, 'stroke-width': 3.5, 'stroke-linejoin': 'round' }, fxPlane);
    s('path', { d: 'M-22 6 24-12-4 8Z', fill: '#DDE6FF', stroke: BLUE, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }, fxPlane);

    // couch + 5 friends + personal props inside one bouncy couch rig, a floor lamp at its side
    const couchRig = s('g', {}, lsv);
    const lamp = floorLamp(Pl, couchRig, LAMP_AT[0], LAMP_AT[1]);
    couch(Pl, s('g', {}, couchRig), { x0: LC.x0, x1: LC.x1, seatY: LC.seatY, ...COUCH_C });
    const lp = LAST_WHO.map(who => pawn(Pl, s('g', {}, couchRig), who === 'late' ? 'yuan' : who, { k: LC.k, crown: who === 'tuan', phones: who === 'cong', colour: who === 'late' ? LATE_C : undefined }));
    // Seat 1 (dian): mini drawing pad + pink stylus
    const propDian = s('g', {}, couchRig);
    s('rect', { x: -48, y: -32, width: 96, height: 64, rx: 10, fill: MIS, transform: 'translate(5 5)' }, propDian);
    s('rect', { x: -48, y: -32, width: 96, height: 64, rx: 10, fill: '#F7F9FF', stroke: BLUE, 'stroke-width': 5 }, propDian);
    s('path', { d: 'M-28 12Q-8 -18 12 6T32 -12', fill: 'none', stroke: PINK, 'stroke-width': 5, 'stroke-linecap': 'round' }, propDian);
    s('circle', { cx: -26, cy: -14, r: 5, fill: YEL }, propDian);
    const stylus = s('g', {}, couchRig);
    s('rect', { x: -5, y: -42, width: 10, height: 48, rx: 5, fill: PINK, stroke: BLUE, 'stroke-width': 3.5 }, stylus);
    s('path', { d: 'M-5 2L0 14L5 2Z', fill: YEL, stroke: BLUE, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }, stylus);
    const dianSpark = s('path', { d: 'M0-14 3.5-3.5 14 0 3.5 3.5 0 14-3.5 3.5-14 0-3.5-3.5Z', fill: PINK, stroke: BLUE, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }, couchRig);
    // Seat 2 (yuan): phone held up + popcorn tub tucked in front
    const propYuanPhone = s('g', {}, couchRig);
    s('rect', { x: -22, y: -38, width: 44, height: 76, rx: 10, fill: MIS, transform: 'translate(4 4)' }, propYuanPhone);
    s('rect', { x: -22, y: -38, width: 44, height: 76, rx: 10, fill: PINK, stroke: BLUE, 'stroke-width': 5 }, propYuanPhone);
    s('rect', { x: -14, y: -26, width: 28, height: 46, rx: 4, fill: '#FFD27A' }, propYuanPhone);
    s('rect', { x: -14, y: -2, width: 28, height: 22, rx: 3, fill: '#6D8FD4' }, propYuanPhone);
    s('circle', { cx: 0, cy: -32, r: 3, fill: BLUE }, propYuanPhone);
    const propYuanCorn = s('g', {}, couchRig);
    for (const [cx, cy, r] of [[-18, -28, 12], [0, -34, 14], [18, -27, 12], [-9, -20, 11], [10, -19, 11]]) s('circle', { cx, cy, r, fill: YEL, stroke: BLUE, 'stroke-width': 4 }, propYuanCorn);
    s('path', { d: 'M-28 -20H28L20 34H-20Z', fill: PAPER, stroke: BLUE, 'stroke-width': 5, 'stroke-linejoin': 'round' }, propYuanCorn);
    s('path', { d: 'M-11 -18L-8 31M9 -18L7 31', stroke: PINK, 'stroke-width': 8 }, propYuanCorn);
    s('path', { d: 'M-28 -20H28L20 34H-20Z', fill: 'none', stroke: BLUE, 'stroke-width': 5, 'stroke-linejoin': 'round' }, propYuanCorn);
    // Seat 3 (cong): purple gamepad held with both hands
    const propCongPad = s('g', {}, couchRig);
    const gPadD = 'M-38-14Q-38-28-22-28H22Q38-28 38-14L46 16Q48 30 34 30Q26 30 22 18H-22Q-26 30-34 30Q-48 30-46 16Z';
    s('path', { d: gPadD, fill: MIS, transform: 'translate(5 5)' }, propCongPad);
    s('path', { d: gPadD, fill: '#A77CF2', stroke: BLUE, 'stroke-width': 5, 'stroke-linejoin': 'round' }, propCongPad);
    s('path', { d: 'M-26-8H-12M-19-15V-1', stroke: PAPER, 'stroke-width': 6, 'stroke-linecap': 'round' }, propCongPad);
    s('circle', { cx: 16, cy: -8, r: 5.5, fill: YEL }, propCongPad);
    s('circle', { cx: 28, cy: 1, r: 5.5, fill: PINK }, propCongPad);
    // Seat 4 (late): yellow-lid drink cup with pink straw in her right hand
    const propLateCup = s('g', {}, couchRig);
    s('path', { d: 'M6 -20L14 -50', stroke: PINK, 'stroke-width': 7, 'stroke-linecap': 'round' }, propLateCup);
    s('path', { d: 'M-22 -18H22L16 32H-16Z', fill: MIS, transform: 'translate(4 4)' }, propLateCup);
    s('path', { d: 'M-22 -18H22L16 32H-16Z', fill: PAPER, stroke: BLUE, 'stroke-width': 5, 'stroke-linejoin': 'round' }, propLateCup);
    s('rect', { x: -25, y: -26, width: 50, height: 12, rx: 6, fill: YEL, stroke: BLUE, 'stroke-width': 4 }, propLateCup);
    s('path', { d: 'M-18 2H18L16 20H-16Z', fill: '#FFE7F4' }, propLateCup);
    // the last page: paper over the whole frame, rising over the couch; its fields; its words
    const page = box(root, 0, 0, FW, FH + PAGE_IN.run, { background: PAPER, boxShadow: `0 -14px 0 ${MIS}`, borderTop: `7px solid ${BLUE}`, overflow: 'hidden' });
    const psv = frameSvg(page);
    s('path', { d: blobPath(PEND[0] - 12, PEND[1] - 365, 535, 84), fill: YEL, opacity: 0.85 }, psv);
    s('path', { d: blobPath(1790, 150, 280, 85), fill: dots(psv, 'fmDotsPage'), opacity: 0.85 }, psv);
    s('path', { d: blobPath(150, 1050, 260, 86), fill: dots(psv, 'fmDotsPage2', YEL), opacity: 0.9 }, psv);
    const eyebrow = box(page, COL.x, COL.eyebrow, null, null, {}, L.small.eyebrow);
    SMALLLOOK.style(eyebrow); Object.assign(eyebrow.style, { left: COL.x + 'px', top: COL.eyebrow + 'px' });
    const rows = L.say.brand.split('\n').map((txt, li) => {
      const row = box(page, COL.x, COL.slogan.y + li * COL.slogan.gap, null, null, { whiteSpace: 'nowrap', transformOrigin: '0 50%' });
      const slab = SAYLOOK.slab(row, li);
      const stamps = SAYLOOK.stamps(row, txt, film.lang);
      SAYLOOK.styleRow(row, COL.slogan.size);
      return { row, slab, stamps, at: T.endHops[0] + li * EIGHTH };
    });
    const site = box(page, COL.x + 4, COL.site.y, null, COL.site.h, { display: 'flex', alignItems: 'center', padding: '0 34px', border: `9px solid ${PINK}`, borderRadius: '18px', font: `900 ${COL.site.size}px ${F.brand}`, color: PINK, letterSpacing: '-0.01em', mixBlendMode: 'multiply', transformOrigin: '30% 50%', background: 'rgba(255,255,255,.6)' }, L.small.site);
    // the two usage rows, each on its own line with its own glyph (a browser window; a laptop with a phone)
    const uses = L.small.uses.map((txt, i) => {
      const el = box(page, COL.x, COL.uses.y[i], null, null, { display: 'flex', alignItems: 'center', gap: '22px', transformOrigin: '0 50%' });
      const chip = box(el, 0, 0, COL.uses.glyph + 22, COL.uses.glyph + 22, { position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', background: i ? YEL : PAPER, border: `4px solid ${BLUE}`, borderRadius: '16px', boxShadow: `5px 5px 0 ${MIS}` });
      chip.appendChild(glyph(['window', 'devices'][i], COL.uses.glyph, BLUE, 2));
      const words = h('span', { text: txt }, el);
      Object.assign(words.style, { font: `400 ${COL.uses.size}px ${F.say}`, color: BLUE, whiteSpace: 'nowrap', lineHeight: '1.1' });
      return el;
    });
    const fine = box(page, COL.x + 2, COL.fine.y, null, null, { font: `700 ${COL.fine.size}px ${F.ui}`, color: BLUE, opacity: '0.85', whiteSpace: 'nowrap', letterSpacing: '0.02em', transformOrigin: '0 50%' }, L.small.fine);
    // Piika, over the page and the couch
    const sv = frameSvg(root);
    const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
    const endRad = (END_ROT * Math.PI) / 180;
    const markRing = s('circle', { cx: f2(PEND[0] + Math.sin(endRad) * BODY_C * PKS[1]), cy: f2(PEND[1] - Math.cos(endRad) * BODY_C * PKS[1]), r: 10, fill: 'none', stroke: PINK, 'stroke-width': 16 }, sv);
    const pk = piika(Pt, s('g', {}, sv), { k: 1, body: PAPER });
    const brand = s('g', {}, sv);
    s('circle', { cx: 114, cy: 175, r: 18.5, fill: Pt.line }, brand);
    const eyeR = s('circle', { cx: 206, cy: 175, r: 18.5, fill: Pt.line }, brand);
    const wink = s('path', { d: 'M184 179c13-18.5 35-18.5 48 0', fill: 'none', stroke: Pt.line, 'stroke-width': 24, 'stroke-linecap': 'round', pathLength: 1, 'stroke-dasharray': 1 }, brand);
    const sparkG = s('g', { transform: 'scale(10)' }, brand);
    const sparks = BRAND.sparkD.map(d => s('path', { d, fill: '#f4c14d', stroke: '#d08a22', 'stroke-width': 1.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, sparkG));
    const lookTo = ([x, y]) => { const dx = x - PEND[0], dy = y - (PEND[1] - BODY_C * PKS[1]), d = Math.hypot(dx, dy) || 1; return [(dx / d) * 16, (dy / d) * 12]; };
    const USES_AT = [COL.x + 500, COL.uses.y[0] + 40];
    return (lt, t) => {
      Pt.setBoil(t); Pl.setBoil(t);
      // --- the last call: the room page glides onto the wall, the couch bounces up, all 5 friends cascade in doing their own things
      const pk0 = t < T.endCard ? 0 : spring(t - T.endCard, ...PAGE_IN.spring);
      const lastOn = pk0 < 0.999;
      last.style.display = lastOn ? '' : 'none';
      if (lastOn) {
        const u = Math.max(0, t - B.last);
        const bp = beatPulse(t);
        // real room page (4 live shares) glides smoothly onto the upper-right wall from the previous `list` shot
        const mwK = E.out3(clamp(u / 0.26));
        const wx = lerp(WALL.x - 110, WALL.x, mwK), wy = lerp(WALL.y + 66, WALL.y, mwK), ws = lerp(WALL.s * 1.15, WALL.s, mwK);
        wallHost.style.transform = `translate(${f2(wx)}px,${f2(wy)}px) rotate(${WALL.rot}deg) scale(${ws.toFixed(4)})`;
        wallHost.style.opacity = f2(clamp(u / 0.12));
        wallPg.set(t);
        const [ox, oy] = turnBy([UIW * ws, 0], WALL.rot);
        const px = wx + ox, py = wy + oy;
        const swing = 9 * ring(t, B.last + 0.08, 1, 0.32, 1.8);
        const [cx, cy] = turnBy(MW_TAG.at, swing);
        const [hx, hy] = turnBy([-MW_TAG.w / 2 + MW_TAG.cut * 0.62, 0], MW_TAG.tilt + swing);
        mwTag.setAttribute('transform', `translate(${f2(px + cx)} ${f2(py + cy)}) rotate(${f2(MW_TAG.tilt + swing)})`);
        mwString.setAttribute('d', `M${f2(px)} ${f2(py)}Q${f2(px + (cx + hx) / 2 - 8)} ${f2(py + (cy + hy) / 2 - 2)} ${f2(px + cx + hx)} ${f2(py + cy + hy)}`);
        mwTape.setAttribute('transform', `translate(${f2(px)} ${f2(py)}) rotate(-26)`);
        mwTag.setAttribute('opacity', f2(clamp(u / 0.14)));
        mwString.setAttribute('opacity', f2(clamp(u / 0.14)));
        mwTape.setAttribute('opacity', f2(0.85 * clamp(u / 0.14)));
        // couch springs up lightly
        const cIn = spring(u, 0.62, 4.2);
        couchRig.setAttribute('transform', `translate(0 ${f2(72 * (1 - cIn))})`);
        lamp(t, LAMP_OFF);
        // staggered cascade of all 5 friends with distinct lively personalities & props
        const ENTER = [0, 0.08, 0.16, 0.24, 0.32];
        const poses = [];
        lp.forEach((pw, i) => {
          const ti = u - ENTER[i], x = LC.seats[i];
          if (ti < 0) {
            pw.set({ show: false });
            poses.push(null);
            return;
          }
          const airD = 0.28, inAir = ti < airD, aq = clamp(ti / airD);
          const hopY = inAir ? lerp(110, 0, E.out3(aq)) - 56 * Math.sin(Math.PI * aq) : 0;
          const wave = Math.sin(u * 13 + i * 1.4);
          const p = {
            show: true, x, y: LC.seatY + hopY,
            s: inAir ? lerp(0.76, 1, E.out3(aq)) : 1,
            sy: inAir ? 1 + 0.12 * Math.sin(Math.PI * aq) : landSq(ti, airD, 0.22, 0.32, 3.6) * (1 - 0.025 * bp),
            eyes: 'happy', mouth: 'grin', mo: 0.85, look: [0, 0], lean: 0, tilt: 0, blush: 0.6,
            blink: blinkAt(t, [B.last + 1.1 + i * 0.27]),
          };
          if (i === 0) {
            // 阿团: energetic host beckoning viewers, crown bouncing on beats
            p.eyes = bp > 0.35 || ti < 0.45 ? 'spark' : 'happy';
            p.hands = { L: [-46, -66 + 10 * Math.sin(u * 9)], R: [50 + 14 * wave, -108] };
            p.lean = -4 + 4 * Math.sin(u * 7);
            p.crownY = -12 * bp - (inAir ? 10 : 0);
            p.crownR = -6 + 10 * Math.sin(u * 8);
            p.look = [1.2 * Math.sin(u * 4), -0.8];
            // on the last beat he reaches over and pulls the lamp's cord
            const reach = E.io2(clamp((t - LAMP_OFF + 0.34) / 0.24));
            if (reach > 0) {
              const at = [(LAMP_AT[0] + LAMP.cord[0] - x) / LC.k, (LAMP_AT[1] + LAMP.cord[1] + 62 + LAMP.pull * bump(t, LAMP_OFF - 0.09, 0.2) - LC.seatY) / LC.k];
              p.hands.L = [lerp(p.hands.L[0], at[0], reach), lerp(p.hands.L[1], at[1], reach)];
              p.look = [lerp(p.look[0], -3, reach), -0.8]; p.lean = lerp(p.lean, -9, reach);
            }
          } else if (i === 1) {
            // 阿点: sketching on her mini drawing pad with pink stylus
            p.eyes = (Math.floor(u * 1.6) % 2 === 0) ? 'happy' : 'dot';
            p.mouth = 'smile'; p.mo = 0.7; p.tilt = -7 + 4 * Math.sin(u * 6);
            p.look = [1.4, 2.2 - 3.6 * Math.max(0, Math.sin(u * 2.5 - 1.2))];
            p.hands = { L: [-26, -46], R: [22 + 9 * Math.sin(u * 16), -52 + 6 * Math.cos(u * 16)] };
          } else if (i === 2) {
            // 小圆: holding up her phone snapping/sharing + popcorn beside her
            p.eyes = bp > 0.45 ? 'spark' : 'happy'; p.blush = 0.85;
            p.lean = 4 * Math.sin(u * 6.5);
            p.look = [-1.4, -2];
            p.hands = { L: [-42, -88 + 6 * Math.sin(u * 8)], R: [34, -56 - 10 * Math.abs(Math.sin(u * 9))] };
          } else if (i === 3) {
            // 大聪明: absorbed gamer rocking with his gamepad & bobbing headphones
            p.eyes = 'wide'; p.mouth = Math.sin(u * 12) > 0 ? 'grin' : 'o'; p.mo = 0.8;
            p.lean = 9 * Math.sin(u * 8); p.tilt = 5 * Math.cos(u * 8);
            p.phonesY = -5 * bp;
            p.look = [1.5, -3.2];
            p.hands = { L: [-28, -48 + 4 * Math.sin(u * 20)], R: [28, -48 - 4 * Math.sin(u * 20)] };
          } else {
            // late friend: waving with LEFT hand (clear of Piika!) + yellow-lid drink cup in right hand
            p.eyes = ti < 0.5 ? 'spark' : 'happy'; p.blush = 0.85;
            p.lean = -5 + 3 * Math.sin(u * 7);
            p.look = [-2.2, -1];
            p.hands = { L: [-40 - 6 * wave, -76], R: [26, -50] };
          }
          pw.set(p);
          poses.push(p);
        });
        // sync personal props tightly to their owners' positions & hands
        const syncProp = (el, idx, ox, oy, rot = 0, sc = 1) => {
          const ps = poses[idx];
          el.style.display = ps ? '' : 'none';
          if (ps) el.setAttribute('transform', `translate(${f2(ps.x + ox * LC.k * ps.s)} ${f2(ps.y + oy * LC.k * ps.s)}) rotate(${f2(rot)}) scale(${f2(sc * ps.s)})`);
        };
        syncProp(propDian, 1, -2, -30, -8 + 3 * Math.sin(u * 5), 1.05);
        syncProp(stylus, 1, poses[1] ? poses[1].hands.R[0] : 22, poses[1] ? poses[1].hands.R[1] - 4 : -52, 28 + 10 * Math.sin(u * 16), 0.95);
        dianSpark.style.display = poses[1] && u > 0.35 ? '' : 'none';
        if (poses[1] && u > 0.35) {
          const spK = 0.55 + 0.5 * Math.abs(Math.sin(u * 14));
          dianSpark.setAttribute('transform', `translate(${f2(poses[1].x + 26 * LC.k)} ${f2(poses[1].y - 46 * LC.k)}) scale(${f2(spK)}) rotate(${f2(u * 90)})`);
        }
        syncProp(propYuanPhone, 2, poses[2] ? poses[2].hands.L[0] : -42, poses[2] ? poses[2].hands.L[1] - 13 : -101, -12 + 4 * Math.sin(u * 7), 0.95);
        syncProp(propYuanCorn, 2, 22, -26, 6, 0.95);
        syncProp(propCongPad, 3, 2 * Math.sin(u * 8), -46, 5 * Math.sin(u * 8), 1.15);
        syncProp(propLateCup, 4, poses[4] ? poses[4].hands.R[0] : 26, poses[4] ? poses[4].hands.R[1] : -50, -6 + 4 * Math.sin(u * 6), 0.95);
        // subtle floating living-room doodles between couch and wall screen
        const fxO = clamp((u - 0.12) / 0.25);
        partyFx.setAttribute('opacity', f2(fxO));
        noteEl.setAttribute('transform', `translate(${f2(815 + 10 * Math.sin(u * 4))} ${f2(518 - 18 * Math.abs(Math.sin(u * 5)))}) rotate(${f2(-10 + 10 * Math.sin(u * 6))})`);
        fxSpark1.setAttribute('transform', `translate(538 ${f2(520 - 12 * bp)}) scale(${f2(0.85 + 0.25 * bp)}) rotate(${f2(u * 35)})`);
        fxSpark2.setAttribute('transform', `translate(1558 ${f2(436 - 10 * bp)}) scale(${f2(0.8 + 0.25 * Math.sin(u * 8))}) rotate(${f2(-u * 40)})`);
        fxHeart.setAttribute('transform', `translate(${f2(1312 + 8 * Math.sin(u * 5))} ${f2(512 - 14 * Math.abs(Math.sin(u * 4.5)))}) scale(${f2(0.85 + 0.2 * bp)}) rotate(${f2(-8 + 8 * Math.sin(u * 5))})`);
        const plQ = (u % 1.4) / 1.4;
        fxPlane.setAttribute('transform', `translate(${f2(lerp(755, 922, E.out2(plQ)))} ${f2(lerp(485, 365, E.out2(plQ)) - 22 * Math.sin(Math.PI * plQ))}) rotate(${f2(-18 + 8 * plQ)}) scale(${f2(0.95)})`);
        fxPlane.setAttribute('opacity', f2(Math.sin(Math.PI * plQ)));
      }
      // --- the page rises over the couch on the downbeat
      page.style.display = pk0 > 0.001 ? '' : 'none';
      if (pk0 > 0.001) page.style.transform = `translateY(${f2((1 - pk0) * (FH + 30 + PAGE_IN.edge) - PAGE_IN.edge)}px)`;
      // --- Piika: on the couch's arm with everyone, then onto the page as itself, landing with the slogan and hopping
      // on the next beat; it turns into the mark and does the mark's gesture, its wink on the second ending hit
      let p = { show: false };
      const j0 = T.endHops[0] - JUMP.air;
      if (t < j0) {
        const nod = beatPulse(t), u = Math.max(0, t - B.last);
        const pan = clamp(u / 0.55);
        p = {
          x: PK2[0], y: PK2[1], s: PKS[0], sy: landSq(t, B.last + 0.1, 0.3, 0.3, 3.4) * (1 - 0.075 * nod), mouth: 'grin',
          eyes: u < 0.45 ? 'wide' : (nod > 0.25 ? 'happy' : 'dot'), look: [lerp(-16, -6, pan) + 3 * Math.sin(u * 4), lerp(-2, -10, pan)], blink: blinkAt(t, [B.last + 1.0]), antenna: ring(t, B.last + 0.1, 18, 0.25, 3) + 14 * nod,
          spark: nod > 0.35 || u < 0.55 ? 1 : 0,
        };
      }
      else if (t < T.endHops[0]) { const q = prog(j0, T.endHops[0], t), [x, y] = hop(t, j0, T.endHops[0], PK2, PEND, JUMP.lift); p = { x, y, s: lerp(PKS[0], PKS[1], q), sy: 1.12, eyes: 'happy', mouth: 'grin', r: lerp(10, END_ROT, q) }; }
      else if (t < T.toMark) {
        const next = T.endHops.slice(1).find(x => t < x), air = next != null && t >= next - HOP.air;
        const landed = T.endHops.filter(x => t >= x).pop();
        p = { x: PEND[0], y: PEND[1], s: PKS[1], sy: 1 + 0.012 * Math.sin(TAU * t / 2.1), eyes: 'happy', mouth: 'grin', mo: 0.85, r: END_ROT };
        if (air) {
          const q = (t - (next - HOP.air)) / HOP.air;
          p.y -= HOP.lift * 4 * q * (1 - q);
          p.sy = 1 + 0.16 * Math.abs(2 * q - 1);
          p.antenna = -12 * Math.sin(TAU * q);
        } else {
          const ready = next == null ? 0 : E.in2(prog(next - HOP.air - 0.08, next - HOP.air, t));
          p.sy *= landSq(t, landed, 0.28, 0.3, 3.4) * (1 - 0.16 * ready);
          p.antenna = ring(t, landed, 18, 0.25, 3);
        }
        if (t >= T.uses[0] + 0.1) { p.eyes = 'dot'; p.mo = 0.75; p.look = lookTo(USES_AT); }
        const wind = E.in2(prog(T.toMark - 0.14, T.toMark, t));
        if (wind > 0) { p.sy *= 1 - 0.2 * wind; p.eyes = 'squeeze'; p.look = [0, 0]; }
      }
      else {
        const g = brandAt(t), gone = E.out2(prog(T.toMark, T.toMark + 0.12, t));
        p = {
          x: PEND[0], y: PEND[1], s: PKS[1] * (1 + ring(t, T.toMark, 0.1, 0.35, 3.2)), sy: 1 + ring(t, T.toMark, 0.2, 0.3, 3.4), r: END_ROT,
          eyes: 'none', mouth: gone < 1 ? 'grin' : 'none', mo: 0.75 * (1 - gone), blush: 0.9 * (1 - gone), antenna: g.antenna + ring(t, T.toMark, -16, 0.3, 3),
        };
        brand.setAttribute('transform', `translate(${f2(p.x)} ${f2(p.y)}) rotate(${f2(END_ROT)}) scale(${(p.s * p.sy ** -0.65).toFixed(4)} ${(p.s * p.sy).toFixed(4)}) translate(-160 -292)`);
        eyeR.setAttribute('opacity', f2(g.eye[0]));
        eyeR.setAttribute('transform', `translate(206 175) scale(1 ${g.eye[1].toFixed(3)}) translate(-206 -175)`);
        wink.setAttribute('opacity', f2(g.wink[0]));
        wink.setAttribute('stroke-dashoffset', g.wink[1].toFixed(3));
        sparks.forEach((el, i) => {
          const [o, tx, ty, sc, rot] = g.sparks[i], [cx, cy] = BRAND.sparkC[i];
          el.setAttribute('opacity', f2(o));
          el.setAttribute('transform', `translate(${f2(cx + tx)} ${f2(cy + ty)}) scale(${sc.toFixed(3)}) rotate(${f2(rot)}) translate(${-cx} ${-cy})`);
        });
      }
      brand.style.display = t >= T.toMark ? '' : 'none';
      pk.set(p);
      const mq = (t - T.toMark) / 0.4;
      markRing.style.display = mq >= 0 && mq < 1 ? '' : 'none';
      if (mq >= 0 && mq < 1) { markRing.setAttribute('r', f2(150 + 300 * E.out3(mq))); markRing.setAttribute('stroke-width', f2(16 * (1 - mq))); }
      // --- the words: the slogan with Piika's landing, the eyebrow, the usage rows, the site on the first ending hit,
      // the fine print; all in place an eighth before the wink's gesture begins
      rows.forEach(({ row, slab, stamps, at }) => {
        const lt2 = t - at;
        row.style.display = lt2 >= -0.02 ? '' : 'none';
        if (lt2 >= -0.02) SAYLOOK.animRow(slab, stamps, lt2, 0);
      });
      const eyeAt = T.endHops[0] + 2 * EIGHTH;
      eyebrow.style.display = t >= eyeAt ? '' : 'none';
      if (t >= eyeAt) SMALLLOOK.anim(eyebrow, t - eyeAt, 0);
      uses.forEach((el, i) => { const q = t - T.uses[i]; el.style.display = q >= 0 ? 'flex' : 'none'; if (q >= 0) popIn(el, q); });
      site.style.display = t >= T.site ? 'flex' : 'none';
      if (t >= T.site) site.style.transform = `rotate(-3deg) scale(${f2(stampK(t - T.site))})`;
      fine.style.display = t >= T.fine ? '' : 'none';
      if (t >= T.fine) popIn(fine, t - T.fine);
    };
  }, 21);
}
