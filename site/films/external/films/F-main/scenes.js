// F-main · the scenes that leave the room. Each covers the frame while it plays (the room runs on under it):
// the delay beat's four homes (20–25), 小圆's phone with the danmaku (54–56; help and party, 46–54, are play.js's),
// the room popped out beside the game (58–62), the biggest picture (64–71.5), and the last claim with the
// end card (71–82).
// Every frame is a pure function of film time (engine/ENGINE.md).
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, TAU, spring, ring, landSq, hop, shakes, pressK, blinkAt, spray, hold } from '../S-kit/kit.js';
import { painter, pawn, piika, couch } from '../S-kit/cast.js';
import { ic, box, avatar, textW, fitSize, UI, roomPage, couchStrip } from '../S-kit/ui.js';
import { home, device, HOME_K } from './homes.js';
import { makePage, UIW, UIH } from './page.js';
import { catVideo, camPic, stackPic } from './pics.js';
import { gamePic, HOPS } from './game.js';
import { T, B, WHO, ARRIVE, BRAND_ONCE } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, PAINTER, SPARKS, COUCH_C, frameSvg, blobPath, marker, boilFilter, SAYLOOK, SMALLLOOK, popK, stampK, labelBox } from './look.js';
import { badge, CORNER, CARD_SMALL, MINI, TUAN_HEAD, HEAD } from './room.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;
const HEADK = 85.8; // a pawn's head centre above its feet, in rig units
const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
/** 1 on every beat of the music (120 BPM, beats on the half second), falling to 0 within 0.2 s. */
const beatPulse = t => { const q = ((t % 0.5) + 0.5) % 0.5; return q < 0.2 ? 1 - q / 0.2 : 0; };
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
/** A tap: a pink ring that opens and fades. */
function tapRing(svg) {
  const c = s('circle', { r: 10, fill: 'none', stroke: PINK, 'stroke-width': 7 }, svg);
  return (t, t0, x, y, r = 50) => {
    const q = (t - t0) / 0.3;
    c.style.display = q >= 0 && q < 1 ? '' : 'none';
    if (q < 0 || q >= 1) return;
    c.setAttribute('cx', f2(x)); c.setAttribute('cy', f2(y)); c.setAttribute('r', f2(10 + r * E.out3(q))); c.setAttribute('opacity', f2(1 - q));
  };
}
const press = (el, k) => { el.style.transform = `translateY(${f2(3 * k)}px) scale(${f2(1 - 0.06 * k)})`; };
function pill(parent, F2, { label, icon, bg = UI.primary, col = '#fff', size = 26, hh = 56 }) {
  const el = box(parent, 0, 0, null, hh, { position: 'static', display: 'flex', alignItems: 'center', gap: '10px', padding: `0 ${size * 0.8}px`, background: bg, color: col, borderRadius: '999px', font: `800 ${size}px ${F2.ui}`, whiteSpace: 'nowrap', transformOrigin: '50% 50%', flex: 'none' });
  if (icon) el.appendChild(ic(icon, { size: size + 4, color: col, sw: 2.4 }));
  h('span', { text: label }, el);
  return el;
}
const keyCap = svg => {
  const g = s('g', {}, svg);
  s('rect', { x: -30, y: -30, width: 60, height: 60, rx: 12, fill: MIS }, g);
  s('rect', { x: -34, y: -34, width: 60, height: 60, rx: 12, fill: PAPER, stroke: BLUE, 'stroke-width': 5 }, g);
  s('path', { d: 'M-4 -18v24M-14 -4l10 10 10-10', fill: 'none', stroke: BLUE, 'stroke-width': 6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, g); // ↓: the hero ducks
  return g;
};
const showSpray = (sp, els, tau, ox, oy, k = 1.3) => els.forEach((e, i) => {
  const q = sp.at(i, tau);
  if (!q || q.o <= 0) { e.style.display = 'none'; return; }
  e.style.display = ''; e.setAttribute('transform', `translate(${f2(ox + q.x)} ${f2(oy + q.y)}) rotate(${f2(q.r)}) scale(${f2(q.s * k)})`); e.setAttribute('opacity', f2(q.o));
});
const sparkEls = (svg, n, d = 'M0-12 3-3 12 0 3 3 0 12-3 3-12 0-3-3Z') => Array.from({ length: n }, (_, k) => s('path', { d, fill: SPARKS[k % 3] }, svg));
const confEls = (svg, n) => Array.from({ length: n }, (_, k) => s('rect', { x: -9, y: -5, width: 18, height: 10, rx: 3, fill: ['#FF5A5F', '#FFD23F', '#4D7CFE', '#3CC47C', '#FF8A3D', '#B57CEB'][k % 6] }, svg));

// ====================================================================================== 7 · the delay: four homes
// Four panels in a row, each close on one person and their screen (a face about 135 px tall, so the faces read at
// 360 px wide), the same game on the four screens. 23.5 the music stops a half beat and the four hold their breath;
// 24.0 阿团 hits his key, the shot lands on the four screens on the same frame and the four answer on that frame;
// 24.5 they cheer; from 24.75 each panel folds into its person's place in the room, where they sit together, and the
// room cheers (T.back).
// (the row sits low enough that the said line's small line covers only the panels' top edge, never 阿团's crown)
const PANEL = { w: 442, h: 640, gap: 24, x0: 40, y0: 426 };
/** The part of each home a panel shows (design px): the face above the screen. */
const VIEW = { w: 225, h: 330, x: 107, y: { tuan: -300, dian: -300, yuan: -200, cong: -205 } };
const VK = (PANEL.w - 16) / VIEW.w; // design px to screen px inside a panel
/**
 * The shot's hit-stop: the screens and the four hold the instant for this long (six frames at 60); the screens flash
 * white for its first FLASH, so the held instant (the ball over the ducked hero) shows for the rest.
 */
const HITSTOP = 0.1, FLASH = 1 / 30;
const panelAt = i => [PANEL.x0 + i * (PANEL.w + PANEL.gap) + PANEL.w / 2, PANEL.y0 + PANEL.h / 2];
/** Where each panel comes from: 阿团's desk in the wide room, the three cards in their corners. */
const SOURCE = { tuan: [400, 760, 0.3, 0], dian: [...CORNER.dian.slice(0, 2), CARD_SMALL * 230 / PANEL.w, CORNER.dian[2]], yuan: [...CORNER.yuan.slice(0, 2), CARD_SMALL * 230 / PANEL.w, CORNER.yuan[2]], cong: [...CORNER.cong.slice(0, 2), CARD_SMALL * 230 / PANEL.w, CORNER.cong[2]] };
/** Where each folds into: the person's own head in the wide room (阿团 at his desk, the friends on the couch). */
const TARGET = { tuan: TUAN_HEAD, dian: HEAD('dian'), yuan: HEAD('yuan'), cong: HEAD('cong') };
const FOLD = 0.16; // a panel's scale when it has folded into a head
/** 阿团's key: its place from his feet (design px) and its size; his hand rests on its top (pawn units). */
const KEY = { dx: 80, dy: -120, s: 1.1 };
const HAND = { x: (KEY.dx - 4 * KEY.s) / HOME_K, rest: (KEY.dy - 34 * KEY.s) / HOME_K - 9, lift: 24 };

export function homesScene(film, L) {
  film.scene('homes', T.homesIn - 0.02, T.back, root => {
    const bg = paperBg(root);
    const bsv = frameSvg(bg);
    s('path', { d: blobPath(1540, 300, 430, 21), fill: dots(bsv, 'fmDotsHomes'), opacity: 0.85 }, bsv);
    s('path', { d: blobPath(300, 980, 330, 22), fill: YEL, opacity: 0.8 }, bsv);
    const panels = WHO.map((who, i) => {
      const el = printCard(root, PANEL.w, PANEL.h);
      const sv = s('svg', { width: PANEL.w - 16, height: PANEL.h - 16, viewBox: `${VIEW.x} ${VIEW.y[who]} ${VIEW.w} ${VIEW.h}`, preserveAspectRatio: 'xMidYMid slice', style: 'display:block;border-radius:3px;overflow:hidden' }, el);
      const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
      // (阿团 has no headphones until the voice beat; 大聪明's are his look)
      const hm = home(Pt, s('g', {}, sv), who, { landscape: true, phones: who === 'cong' });
      const game = gamePic(hm.dev.screen, hm.dev.sw, hm.dev.sh);
      // the shot, the same frame in every home: the screen flashes white, rays around it
      const fx = s('g', {}, sv);
      const { sx, sy, sw, sh } = hm.dev, cx = sx + sw / 2, cy = sy + sh / 2, R = Math.max(sw, sh) / 2;
      const flash = s('rect', { x: sx, y: sy, width: sw, height: sh, fill: '#FFFFFF' }, fx);
      const rays = Array.from({ length: 8 }, (_, k) => {
        const a = (k / 8) * TAU + 0.3;
        return marker(fx, `M${f2(cx + Math.cos(a) * (R + 6))} ${f2(cy + Math.sin(a) * (R * 0.7 + 6))}L${f2(cx + Math.cos(a) * (R + 26))} ${f2(cy + Math.sin(a) * (R * 0.7 + 26))}`, { w: 4, col: PINK });
      });
      // the face's offset from the panel's centre (screen px), for folding the face onto the person in the room
      const faceY = (hm.base[1] - HEADK * HOME_K - VIEW.y[who]) * VK + 8 - PANEL.h / 2;
      tape(el, PANEL.w / 2 - 70, -20, 140, [-3, 4, -2, 3][i]);
      return { el, Pt, hm, game, flash, rays, who, sv, faceY };
    });
    // the cause: 阿团's key beside his face, his hand over it from the charge, down on it on the shot
    const tu = panels[0];
    const key = keyCap(s('g', {}, tu.sv));
    const keyAt = [tu.hm.base[0] + KEY.dx, tu.hm.base[1] + KEY.dy];
    const keyBurst = sparkEls(tu.sv, 8, 'M0-7 2-2 7 0 2 2 0 7-2 2-7 0-2-2Z');
    const keySp = spray(140, 8, { dir: -90, cone: 300, speed: [120, 260], g: 300, drag: 2.6, life: 0.5 });
    // a straight pink line through the four screens at the instant of the shot
    const top = frameSvg(root, 'pointer-events:none');
    const line = marker(top, '', { w: 8, col: PINK });
    line.el.setAttribute('stroke-dasharray', '0.02 0.012');
    function act(who, i, t, hm) {
      const [bx, by] = hm.base;
      const p = { x: bx, y: by, sy: 1 + 0.012 * Math.sin(TAU * t / 2.1 + i), eyes: 'dot', look: [0, 2.8], mouth: 'smile', mo: 0.5, hands: who === 'yuan' ? { L: [-34, -30], R: [34, -30] } : null, hy: 0, lean: 0 };
      const up = bump(t, T.jump, 0.38);
      if (up > 0) { p.y -= 34 * up; p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.7; }
      const back = bump(t, T.duck - 0.06, 0.46);
      if (back > 0) { p.sy *= 1 - 0.12 * back; p.hy = 7 * back; p.lean = (i % 2 ? 7 : -7) * back; p.eyes = 'squeeze'; p.mouth = 'wavy'; }
      const dbl = bump(t, T.dbl[0], 0.25) + bump(t, T.dbl[1], 0.25);
      if (dbl > 0) { p.y -= 24 * dbl; p.eyes = 'spark'; p.mouth = 'grin'; p.mo = 0.7; }
      if (t >= T.charge && t < T.shot) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.95; p.sy = 1.05; p.hy = -3; p.look = [0, 3.4]; }
      // the answer, the same for all four on the same frame: thrown back, eyes shut, then the cheer
      if (t >= T.shot && t < T.cheer) {
        const j = bump(t, T.shot, 0.3);
        p.y -= 30 * j; p.sy = landSq(t, T.shot + 0.3, 0.2, 0.3, 4); p.lean = (i % 2 ? -9 : 9) * j; p.eyes = 'squeeze'; p.mouth = 'grin'; p.mo = 1;
      }
      if (t >= T.cheer) {
        const ch = bump(t, T.cheer, 0.46);
        p.y -= 52 * ch; p.eyes = ch > 0 ? 'spark' : 'happy'; p.mouth = 'grin'; p.mo = 1;
        if (who === 'tuan') { p.crownY = -150 * bump(t, T.cheer, 0.8); p.crownR = 360 * E.out2(prog(T.cheer, T.cheer + 0.8, t)); }
      }
      // 阿团's hand: over his key from the charge, trembling through the held breath, down on it on the shot's frame
      if (who === 'tuan' && t >= T.charge + 0.2 && t < T.cheer) {
        const up = 1 - E.in2(prog(T.shot - 0.08, T.shot, t)), shake = t >= T.still && t < T.shot ? 0.8 * Math.sin(t * 90) : 0;
        p.hands = { R: [HAND.x + shake, HAND.rest - HAND.lift * up, spring(t - (T.charge + 0.2), 0.4, 3.2)] };
      }
      p.blink = t < T.charge ? blinkAt(t, [B.delay + 0.9 + i * 0.13, B.delay + 2.1 + i * 0.07]) : 0;
      return p;
    }
    return (lt, t) => {
      const tS = hold(t, T.shot, HITSTOP); // the screens and the four hold the shot's instant
      bg.style.opacity = f2(1 - E.in2(prog(T.homesOut, T.homesOut + 0.3, t)));
      panels.forEach((pn, i) => {
        const { el, hm, game, flash, rays, who, Pt, faceY } = pn;
        const [x1, y1] = panelAt(i), [x0, y0, s0, r0] = SOURCE[who], [tx, ty] = TARGET[who];
        const inK = spring(t - (T.homesIn + i * 0.04), 0.55, 3.0);
        const fold = E.io2(prog(T.homesOut + i * 0.03, T.homesOut + 0.3 + i * 0.03, t));
        let x = lerp(x0, x1, inK), y = lerp(y0, y1, inK), sc = lerp(s0, 1, inK), rot = lerp(r0, [-1.5, 1, -1, 1.5][i], inK);
        if (fold > 0) { sc = lerp(1, FOLD, fold); x = lerp(x1, tx, fold); y = lerp(y1, ty - faceY * FOLD, fold); rot = lerp(rot, 0, fold); }
        el.style.left = f2(x - PANEL.w / 2) + 'px'; el.style.top = f2(y - PANEL.h / 2) + 'px';
        el.style.transform = `rotate(${f2(rot)}deg) scale(${f2(Math.max(0.01, sc))})`;
        el.style.opacity = f2(1 - clamp((fold - 0.75) / 0.25));
        game.set(tS);
        flash.style.display = t >= T.shot && t < T.shot + FLASH ? '' : 'none';
        rays.forEach(r => r.draw(tS, T.shot, 0.08, T.shot + 0.4));
        hm.pawn.set(act(who, i, tS, hm));
        Pt.setBoil(t);
      });
      // 阿团's key: in with the charge, trembling through the held breath, pressed flat on the shot
      const kOn = t >= T.charge + 0.2 && t < T.cheer;
      key.style.display = kOn ? '' : 'none';
      if (kOn) {
        const pop = spring(t - (T.charge + 0.2), 0.4, 3.2), hit = t >= T.shot ? 1 - ring(t, T.shot, 0.3, 0.3, 5) : 1;
        const shake = t >= T.still && t < T.shot ? 1.2 * Math.sin(t * 90) : 0;
        key.setAttribute('transform', `translate(${f2(keyAt[0] + shake)} ${f2(keyAt[1])}) scale(${f2(KEY.s * pop / Math.max(0.5, hit))},${f2(KEY.s * pop * hit)})`);
        key.setAttribute('opacity', f2(1 - prog(T.cheer - 0.15, T.cheer, t)));
      }
      showSpray(keySp, keyBurst, t - T.shot, keyAt[0], keyAt[1] - 10, 1.1);
      const y = PANEL.y0 + PANEL.h * 0.64;
      line.el.setAttribute('d', `M${PANEL.x0 - 10} ${y}H${PANEL.x0 + 4 * PANEL.w + 3 * PANEL.gap + 10}`);
      line.draw(tS, T.shot, 0.05, T.cheer);
    };
  }, 20);
}

// ====================================================================================== 15 · danmaku on 小圆's phone
const PH = { x: 420, y: 300, w: 1280, h: 630 };
const PS = { x: PH.x + 50, y: PH.y + 34, w: PH.w - 100, h: PH.h - 68 };
export const DANMAKU_TGT = [PS.x + PS.w - 140, PS.y + PS.h - 38];
export function danmakuScene(film, L) {
  film.scene('danmaku', B.danmaku - 0.02, B.tomato, root => {
    const bg = paperBg(root);
    const bsv = frameSvg(bg);
    s('path', { d: blobPath(1500, 300, 460, 41), fill: YEL, opacity: 0.85 }, bsv);
    s('path', { d: blobPath(520, 860, 380, 42), fill: dots(bsv, 'fmDotsDm'), opacity: 0.8 }, bsv);
    const sv = frameSvg(root);
    const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
    const body = s('g', {}, sv);
    Pt.shape(body, 'rect', { x: PH.x, y: PH.y, width: PH.w, height: PH.h, rx: 70 }, BLUE, { lineW: 4 });
    const scrSvg = s('svg', { x: PS.x, y: PS.y, width: PS.w, height: PS.h, viewBox: `0 0 ${PS.w} ${PS.h}`, style: 'overflow:hidden' }, sv);
    const rc = gamePic(scrSvg, PS.w, PS.h);
    // her hands on the phone's sides
    const hands = s('g', {}, sv);
    for (const x of [PH.x + 6, PH.x + PH.w - 6]) Pt.shape(hands, 'circle', { cx: x, cy: PH.y + PH.h * 0.62, r: 62 }, '#3FA9FF', { lineW: 3 });
    // the player bar on the screen: the sharer, the game, 显示弹幕
    const ov = box(root, PS.x, PS.y, PS.w, PS.h, { overflow: 'hidden', borderRadius: '10px' });
    const bullets = box(ov, 0, 0, PS.w, PS.h, {});
    const bar = box(ov, 0, PS.h - 76, PS.w, 76, { display: 'flex', alignItems: 'center', gap: '14px', padding: '0 22px', background: 'linear-gradient(transparent, rgba(0,0,0,.62))', font: `800 28px ${F.ui}`, color: '#fff' });
    bar.appendChild(avatar('tuan', 44, { crown: true }));
    h('span', { text: L.win.game }, bar);
    const gap = h('div', {}, bar); gap.style.flex = '1';
    const tgl = pill(bar, F, { label: L.ui.showOverlay, icon: 'chat', bg: 'rgba(255,255,255,.2)', size: 26, hh: 54 });
    const B3 = L.pic.bullets, ORDER = [0, 1, 2, 0, 2], LANE = [56, 150, 244, 104, 198];
    const bl = T.bullets.map((t0, i) => {
      const el = box(bullets, 0, LANE[i], null, 80, { font: `900 64px ${F.ui}`, color: '#FFFFFF', whiteSpace: 'nowrap', WebkitTextStroke: '3px #1B1D22', paintOrder: 'stroke fill', textShadow: `5px 5px 0 ${MIS}` }, B3[ORDER[i]]);
      return { el, t0 };
    });
    const fx = frameSvg(root, 'pointer-events:none');
    const tap = tapRing(fx);
    return (lt, t) => {
      rc.set(t);
      Pt.setBoil(t);
      const on = t >= T.overlay + 0.04;
      tgl.style.background = on ? UI.primary : 'rgba(255,255,255,.2)';
      press(tgl, pressK(t, T.overlay));
      tap(t, T.overlay, ...DANMAKU_TGT, 60);
      bl.forEach(({ el, t0 }) => {
        const q = (t - t0) / 1.7;
        el.style.display = on && q >= 0 && q < 1 ? '' : 'none';
        if (q >= 0 && q < 1) el.style.transform = `translateX(${f2(PS.w + 20 - q * (PS.w + 520))}px)`;
      });
      // the phone bobs in her hands with each of her presses
      const bob = HOPS.yuan.reduce((m, [k]) => m + 10 * bump(t, k, 0.2), 0);
      sv.style.transform = ov.style.transform = `translateY(${f2(bob)}px)`;
    };
  }, 20);
}

// ====================================================================================== 17 · the room as a small window
const SCR = { x: 250, y: 96, w: 1620, h: 911 };
const MINIW = { x: 1420, y: 150, w: 410, h: 260 };
const PG = { s: 0.62 };
PG.x = SCR.x + (SCR.w - UIW * PG.s) / 2; PG.y = SCR.y + (SCR.h - UIH * PG.s) / 2;
const POPBTN = [1040, 16];
export const POP_TGT = [PG.x + (POPBTN[0] + 26) * PG.s, PG.y + (POPBTN[1] + 26) * PG.s];
export function popoutScene(film, L) {
  film.scene('popout', B.popout - 0.02, B.stop, root => {
    paperBg(root);
    const sv = frameSvg(root);
    const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
    // his screen, the game borderless across it
    Pt.shape(sv, 'rect', { x: SCR.x - 22, y: SCR.y - 22, width: SCR.w + 44, height: SCR.h + 44, rx: 34 }, BLUE, { lineW: 4 });
    const gsv = s('svg', { x: SCR.x, y: SCR.y, width: SCR.w, height: SCR.h, viewBox: `0 0 ${SCR.w} ${SCR.h}`, style: 'overflow:hidden' }, sv);
    const game = gamePic(gsv, SCR.w, SCR.h);
    // the room page over the game, then the small window
    const pgHost = box(root, PG.x, PG.y, UIW, UIH, { transformOrigin: '0 0' });
    const P = roomPage(pgHost, F, L, { W: UIW, H: UIH });
    P.set({ present: 4, strip: true, heading: true });
    const pb = box(P.top, POPBTN[0], POPBTN[1], 52, 52, { borderRadius: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', transformOrigin: '50% 50%' });
    const pbs = s('svg', { width: 34, height: 34, viewBox: '0 0 24 24', fill: 'none', stroke: UI.ink, 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, pb);
    pbs.innerHTML = '<rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="12" width="7" height="5" rx="1" fill="currentColor"/>';
    const tip = box(P.el, POPBTN[0] - 120, 92, null, 56, { padding: '0 20px', display: 'flex', alignItems: 'center', background: UI.ink, color: '#fff', borderRadius: '12px', font: `800 28px ${F.ui}`, whiteSpace: 'nowrap' }, L.ui.popOut);
    const mini = box(root, MINIW.x, MINIW.y, MINIW.w, MINIW.h, { background: UI.paper, border: `3px solid ${UI.ink}`, borderRadius: '18px', boxShadow: `8px 8px 0 ${MIS}`, overflow: 'hidden', transformOrigin: '50% 0' });
    const mt = box(mini, 0, 0, MINIW.w, 50, { display: 'flex', alignItems: 'center', gap: '10px', padding: '0 16px', borderBottom: `2px solid ${UI.line}`, font: `800 24px ${F.ui}`, color: UI.ink });
    mt.appendChild(ic('mark', { size: 30, color: UI.ink, sw: 2.2 }));
    h('span', { text: L.ui.lounge }, mt);
    const stripHost = box(mini, 15, 66, 380, 114, {});
    const strip = couchStrip(stripHost, F, { w: 380, names: L.names, who: ['tuan', 'dian', 'yuan', 'cong'] });
    const vRow = box(mini, 16, 196, MINIW.w - 32, 48, { display: 'flex', alignItems: 'center', gap: '10px' });
    for (const n of ['mic', 'headphones', 'chat']) { const b = box(vRow, 0, 0, 56, 44, { position: 'static', display: 'flex', alignItems: 'center', justifyContent: 'center', background: UI.pill, borderRadius: '12px' }); b.appendChild(ic(n, { size: 26, color: UI.ink, sw: 2.2 })); }
    // 阿团 in front of his screen, bottom left; Piika
    const fg = frameSvg(root);
    const Pf = painter(fg, 'riso', { ...PAINTER, paper: PAPER });
    const tuan = pawn(Pf, s('g', {}, fg), 'tuan', { k: 3.0, crown: true, phones: true });
    const pk = piika(Pf, s('g', {}, fg), { k: 1, body: PAPER });
    const fx = frameSvg(root, 'pointer-events:none');
    const slap = sparkEls(fx, 10);
    const slapSp = spray(51, 10, { dir: -90, cone: 300, speed: [300, 700], g: 900, drag: 2.4, life: 0.6 });
    const tap = tapRing(fx);
    return (lt, t) => {
      game.set(t);
      Pt.setBoil(t); Pf.setBoil(t);
      // the page: in, the button pressed, then it shrinks into the small window's place
      const shrink = E.in2(prog(T.popSmall - 0.02, T.popSmall + 0.16, t));
      const pageOn = t < T.popSmall + 0.17;
      pgHost.style.display = pageOn ? '' : 'none';
      if (pageOn) {
        const sc = lerp(PG.s, MINIW.w / UIW, shrink), x = lerp(PG.x, MINIW.x, shrink), y = lerp(PG.y, MINIW.y, shrink);
        pgHost.style.transform = `translate(${f2(x - PG.x)}px,${f2(y - PG.y)}px) scale(${f2(sc)})`;
        const inK = spring(t - (B.popout - 0.02), 0.6, 3.4);
        pgHost.style.opacity = f2(Math.min(1, inK * 2));
        pb.style.background = t >= T.popClick ? UI.selected : 'transparent';
        press(pb, pressK(t, T.popClick + 0.25));
        tip.style.display = t >= T.popClick && t < T.popSmall ? 'flex' : 'none';
      }
      const mk = t < T.popSmall + 0.14 ? 0 : 1;
      mini.style.display = mk ? '' : 'none';
      if (mk) {
        const s1 = 1 + 0.08 * popK(t, T.popSmall + 0.14);
        mini.style.transform = `scale(${f2(s1)})`;
        // the friends in the small window wave at 52.0
        strip.seats.forEach((g, i) => { const w = bump(t, T.playOn + i * 0.08, 0.3) + bump(t, T.playOn + 0.5 + i * 0.08, 0.3); g.setAttribute('transform', `translate(0 ${f2(-10 * w)})`); });
      }
      showSpray(slapSp, slap, t - (T.popSmall + 0.14), MINIW.x + MINIW.w / 2, MINIW.y + 10, 1.3);
      // Piika hops onto the window's top edge, watches the game nodding with the music, hops when the friends in the
      // small window wave, and winks at 阿团 when he glances up at it
      const pTop = [MINIW.x + MINIW.w - 90, MINIW.y + 4];
      if (t < T.piikaSit - 0.3) pk.set({ show: false });
      else if (t < T.piikaSit) { const [x, y] = hop(t, T.piikaSit - 0.3, T.piikaSit, [1980, 1000], pTop, 380); pk.set({ x, y, s: 0.36, sy: 1.12, eyes: 'wide', mouth: 'grin', spark: 0.6, r: -20 }); }
      else {
        const bp = beatPulse(t), wave = bump(t, T.playOn, 0.3), wink = t >= T.glanceMini + 0.15 && t < T.glanceMini + 0.5;
        pk.set({
          x: pTop[0], y: pTop[1] - 24 * wave, s: 0.36, sy: landSq(t, T.piikaSit, 0.28, 0.3, 3.4) * (1 - 0.04 * bp),
          eyes: t < T.piikaSit + 0.35 ? 'squeeze' : wink ? 'wink' : wave > 0 ? 'happy' : t >= T.playOn + 0.5 && t < T.glanceMini + 0.15 ? 'dot' : 'happy',
          mouth: 'grin', look: t >= T.playOn + 0.5 && t < T.glanceMini + 0.5 ? [-16, 6] : [-12, 12], spark: wave + (wink ? 0.7 : 0),
          antenna: ring(t, T.piikaSit, 16, 0.25, 3) + ring(t, T.playOn, 12, 0.3, 3) + 6 * bp + 3 * Math.sin(t * 2.3),
          blink: blinkAt(t, [T.piikaSit + 0.7, T.playOn + 0.8, T.glanceMini + 0.7]),
        });
      }
      // 阿团 plays; at 53.0 he glances at the small window and laughs
      const glance = t >= T.glanceMini && t < T.glanceMini + 0.9;
      const lg = glance ? bump(t, T.glanceMini + 0.2, 0.25) + bump(t, T.glanceMini + 0.45, 0.25) : 0;
      tuan.set({ x: 180, y: 1215 - 16 * lg, sy: 1 + 0.012 * Math.sin(TAU * t / 2.1), eyes: glance ? 'happy' : 'dot', look: glance ? [3.4, -2] : [2.6, -2.4], mouth: glance ? 'grin' : 'smile', mo: glance ? 0.9 : 0.5, blink: blinkAt(t, [B.party + 0.2]), tilt: glance ? -6 : 0 });
      tap(t, T.popClick + 0.25, ...POP_TGT, 40);
    };
  }, 20);
}

// ====================================================================================== 19 · the biggest picture
const PST = { x: 700, y: 26, s: 0.8 }; // the page on the poster
const PSEAT = { tuan: 300, dian: 660, piika: 960, yuan: 1260, cong: 1620 };
const PSEAT_Y = 1052, PPK = 2.1;
const PCARD = { dian: [170, 470, -6], yuan: [340, 620, 5], cong: [150, 760, -3] };
// where the eye is on the poster: [t, ax, ay, z, ease], a push-in by z toward (ax, ay), which
// stays put on the frame; z 1 is the whole. The keys; the whole for the labels and the line; in on 大聪明 as his
// wind-up ends and he throws (late enough that the last label, on the top row the push-in leaves, stands its
// reading time), along with the tomato to 阿团 and its splat; the whole again for the cheer, the hop and the end
const WHOLE = [960, 648, 1];
const LOOK = [
  [B.poster, ...WHOLE], [T.throw2 + 0.25, ...WHOLE], [T.throw2 + 0.45, 1620, 1000, 1.35, E.io2], [T.throw2 + 0.5, 1620, 1000, 1.35], [T.wow, 300, 1000, 1.35, E.io2],
  [T.wow + 0.3, 300, 1000, 1.35], [T.wow + 0.6, ...WHOLE, E.io2], [T.lastClickA, ...WHOLE],
];
const lookAt = t => {
  let i = 1;
  while (i < LOOK.length - 1 && LOOK[i][0] <= t) i++;
  const a = LOOK[i - 1], b = LOOK[i], q = t <= a[0] ? 0 : t >= b[0] ? 1 : (b[4] || E.lin)((t - a[0]) / (b[0] - a[0]));
  return [lerp(a[1], b[1], q), lerp(a[2], b[2], q), lerp(a[3], b[3], q)];
};
/**
 * The poster's six parts, labelled one a beat (T.labels): [label key, centre x, centre y, tilt]. Watching together
 * and playing together share the top row of tiles, each on its tile's top edge so that the video and the four
 * figures stay in sight under it (同步观看 on the video, 远程同乐 on the game); all six are set a size smaller than
 * four were alone. Watching together wears the product's own word (ui.watchTogether).
 */
const PARTS = [['chat', 1700, 236, -3], ['voice', 660, 700, 2.5], ['screen', 1239, 400, -2], ['files', 1711, 606, 3],
  ['watchTogether', 1418, 120, 2], ['play', 1078, 130, -2.5]];
/**
 * The labels' size, their sides' padding, the least gap between the two side by side on the top row, and the span
 * those two take at the poster's size (further right they would run over the chat column's name). The six share
 * one size, LABEL_PX, or smaller as longer words need for the two to keep their gap; and when longer words run past
 * the span's right end, the two move left together, as far as its left end allows.
 */
const LABEL_PX = 80, LABEL_PAD = 26, LABEL_GAP = 24, TOP_ROW = [924, 1572];
function labelLayout(L, F) {
  const [a, b] = ['play', 'watchTogether'].map(k => PARTS.find(p => p[0] === k));
  const w = p => textW(L.label[p[0]] ?? L.ui[p[0]], `400 ${LABEL_PX}px ${F.say}`);
  const k = Math.min(1, (2 * (b[1] - a[1] - LABEL_GAP - 2 * LABEL_PAD)) / (w(a) + w(b)));
  const half = p => (w(p) * k + 2 * LABEL_PAD) / 2;
  const dx = Math.max(0, Math.min(b[1] + half(b) - TOP_ROW[1], a[1] - half(a) - TOP_ROW[0]));
  return { px: LABEL_PX * k, shift: { [a[0]]: -dx, [b[0]]: -dx } };
}
/**
 * The video the room watched together (the sync beat) plays on its tile through the poster, a loop a bar long: the
 * chase, then the cat in its box. Given as the film times of the sync beat that show those frames and no player
 * control (before the seek bar comes up, after it has gone).
 */
const loopVideo = t => { const q = (t - B.poster) % 2; return q < 0.75 ? T.video + q : T.play + 0.6 + (q - 0.75); };
/** The impact frames of the poster's two hits (64.0 and the splat): a pink flash this long. */
const IMPACT = 0.1;
export function posterScene(film, L) {
  film.scene('poster', B.poster - 0.02, T.lastClickA, root => {
    const all = box(root, 0, 0, FW, FH, { transformOrigin: '0 0' });
    const bg = box(all, -200, -200, FW + 400, FH + 400, { background: PAPER });
    const bsv = frameSvg(all);
    const burstP = s('path', { d: '', fill: YEL }, bsv);
    const star = (cx, cy, r1, r2, n, seed) => { let d = ''; for (let i = 0; i < n * 2; i++) { const a = (i / (n * 2)) * TAU, r = i % 2 ? r2 * (0.9 + 0.2 * Math.sin(i * seed)) : r1; d += `${i ? 'L' : 'M'}${f2(cx + Math.cos(a) * r)} ${f2(cy + Math.sin(a) * r)}`; } return d + 'Z'; };
    s('path', { d: blobPath(1250, 420, 640, 61), fill: dots(bsv, 'fmDotsPoster'), opacity: 0.75 }, bsv);
    // the page: the room as it is now, four shares tiled, the chat with the screenshot
    const pgHost = box(all, PST.x, PST.y, UIW, UIH, { transformOrigin: '0 0', transform: `scale(${PST.s}) rotate(-1.2deg)` });
    box(pgHost, 30, 34, UIW, UIH, { borderRadius: '30px', background: PINK, opacity: '0.9', mixBlendMode: 'multiply' });
    const pg = makePage(pgHost, F, L, { game: gamePic });
    [[-40, -26, -8], [UIW - 150, -30, 7]].forEach(([x, y, r]) => box(pgHost, x, y, 210, 60, { background: YEL, opacity: '0.8', transform: `rotate(${r}deg)`, zIndex: 5, mixBlendMode: 'multiply' }));
    // the couch across the whole width, the four, Piika in the middle, their devices
    const sv = frameSvg(all);
    const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
    // the three homes, pinned on the left, dotted to their seats
    const lines = frameSvg(all, 'pointer-events:none');
    const cards = ARRIVE.map((who, i) => {
      const [x, y, r] = PCARD[who];
      const el = box(all, x - 115, y - 86, 230, 172, { background: PAPER, padding: '7px', borderRadius: '6px', boxShadow: `8px 8px 0 ${MIS}`, transform: `rotate(${r}deg)` });
      const csv = s('svg', { width: 216, height: 158, viewBox: '0 -300 440 330', preserveAspectRatio: 'xMidYMid slice', style: 'display:block;border-radius:3px;overflow:hidden' }, el);
      const cp = painter(csv, 'riso', { ...PAINTER, paper: PAPER });
      const hm = home(cp, s('g', {}, csv), who, { person: false });
      MINI(s('g', {}, hm.dev.screen), hm.dev.sw, hm.dev.sh);
      tape(el, 55, -20, 120, [-4, 3, -2][i]);
      const ln = marker(lines, `M${x + 90} ${y}Q${(x + PSEAT[who]) / 2} ${y - 160} ${PSEAT[who]} ${PSEAT_Y - HEADK * PPK - 70}`, { w: 6, col: PINK });
      ln.el.setAttribute('stroke-dasharray', '0.02 0.014');
      return { el, cp, ln };
    });
    const couchG = s('g', {}, sv);
    couch(Pt, couchG, { x0: 60, x1: 1860, seatY: PSEAT_Y, ...COUCH_C });
    const pg2 = s('g', {}, sv);
    const pawns = {};
    for (const who of WHO) pawns[who] = pawn(Pt, pg2, who, { k: PPK, crown: who === 'tuan', phones: who === 'tuan' || who === 'cong' });
    const pk = piika(Pt, s('g', {}, sv), { k: 1, body: PAPER });
    const devG = s('g', {}, sv);
    const devs = {
      tuan: device(Pt, devG, 'laptop', PSEAT.tuan, PSEAT_Y + 8, 220),
      dian: device(Pt, devG, 'laptop', PSEAT.dian, PSEAT_Y + 8, 200),
      yuan: device(Pt, devG, 'phone', PSEAT.yuan, PSEAT_Y - 16, 72),
      cong: device(Pt, devG, 'tablet', PSEAT.cong, PSEAT_Y + 8, 200),
    };
    const dvGame = gamePic(devs.tuan.screen, devs.tuan.sw, devs.tuan.sh);
    const dvVid = catVideo(devs.dian.screen, devs.dian.sw, devs.dian.sh);
    const dvStack = stackPic(devs.yuan.screen, devs.yuan.sw, devs.yuan.sh, T.phoneLand - 2.5);
    const dvCam = camPic(devs.cong.screen, devs.cong.sw, devs.cong.sh, T.dianWatch);
    // voice rings, key caps, the tomato, confetti, bullets and reactions
    const fx = frameSvg(all, 'pointer-events:none');
    const head = who => [PSEAT[who], PSEAT_Y - HEADK * PPK];
    const rings = WHO.map(() => s('circle', { r: 50, fill: 'none', stroke: PINK, 'stroke-width': 7 }, fx));
    const tomato = s('g', {}, fx);
    s('circle', { r: 30, fill: '#FF4B3E' }, tomato); s('path', { d: 'M-12 -26l12 8 12-8-6 12h-12Z', fill: '#3CC47C' }, tomato);
    const splat = s('path', { d: 'M-50 -10C-60 -44-20-60 0-48S56-52 54-14 40 40 10 34-44 40-50-10Z', fill: '#FF4B3E', opacity: 0.92 }, fx);
    const conf = confEls(fx, 120);
    const confSp = [0, 1, 2, 3, 4, 5].map(k => spray(70 + k, 20, { dir: -90, cone: 170, speed: [800, 1700], g: 1500, drag: 1.7, life: 1.8, size: [1, 1.8] }));
    const ORIG = [[PST.x + 300, 200], [PST.x + 700, 200], [PST.x + 300, 520], [PST.x + 700, 520], [PSEAT.tuan, 860], [PSEAT.cong, 860]];
    const blt = box(all, 0, 0, FW, FH, { overflow: 'hidden', pointerEvents: 'none' });
    const BL = L.pic.bullets;
    const bullets = Array.from({ length: 9 }, (_, i) => box(blt, 0, [120, 220, 320][i % 3] + (i % 2) * 20, null, 64, { font: `900 64px ${F.ui}`, color: '#FFFFFF', whiteSpace: 'nowrap', WebkitTextStroke: '4px #1B1D22', paintOrder: 'stroke fill', textShadow: `4px 4px 0 ${MIS}` }, BL[i % 3]));
    // the six labels: printed tags stamped onto their parts, one a beat (the files label on the file card's lower
    // edge, which moves down when the card grows for longer words)
    const lay = labelLayout(L, F);
    const tags = PARTS.map(([k, x, y, r]) => {
      const el = box(all, 0, 0, null, null, { font: `400 ${lay.px}px ${F.say}`, color: BLUE, whiteSpace: 'nowrap', lineHeight: '1.06', textShadow: `5px 4px 0 ${MIS}`, transformOrigin: '50% 50%' }, L.label[k] ?? L.ui[k]);
      labelBox(el, { bg: YEL, pad: `6px ${LABEL_PAD}px 14px` });
      return { el, x: x + (lay.shift[k] ?? 0), y: k === 'files' ? y + pg.cardGrow * PST.s : y, r };
    });
    // (laid over, not multiplied: a multiplied flash over the splat's confetti crashes the renderer on 69.0's frame)
    const flash = box(root, 0, 0, FW, FH, { background: PINK, opacity: '0.45' });
    const quake = t => shakes(t, [[B.poster, 0.35, 16, 3], [T.wow, 0.45, 20, 5], [T.flop, 0.3, 10, 6]]);
    const pose = (who, t) => {
      const i = WHO.indexOf(who), [hx] = head(who);
      const p = { x: hx, y: PSEAT_Y, sy: 1 + 0.014 * Math.sin(TAU * (t / 2.1 + i * 0.27)), eyes: 'happy', look: [0, -1.5], mouth: 'grin', mo: 0.7, hands: who === 'yuan' ? { L: [-34, -32], R: [34, -32] } : null };
      // every beat a small bounce: the room is alive
      p.y -= 8 * Math.max(0, Math.sin(TAU * (t - B.poster) * 2 + i));
      // the voice label lands on them: they sing out, all four at once
      if (t >= T.labels[1] && t < T.labels[1] + 0.5) { p.y -= 26 * bump(t, T.labels[1], 0.3); p.eyes = 'spark'; p.mo = 1; }
      if (who === 'cong' && t >= T.throw2 && t < T.throw2 + 0.6) { p.lean = -14 * bump(t, T.throw2, 0.35) + 10 * bump(t, T.throw2 + 0.45, 0.3); p.eyes = 'squeeze'; }
      if (t >= T.wow && t < T.hop) {
        if (who === 'tuan') { p.sy *= 1 - ring(t, T.wow, 0.24, 0.3, 3.4); p.eyes = 'squeeze'; p.mouth = 'wavy'; p.crownR = 24; p.crownY = 4; }
        else { p.eyes = 'squeeze'; p.mo = 1; p.y -= 30 * bump(t, T.wow + 0.1 + i * 0.04, 0.4) + 34 * bump(t, T.wow + 0.6 + i * 0.05, 0.36); }
      }
      if (t >= T.hop) {
        const up = bump(t, T.hop + i * 0.03, 0.46);
        p.y -= 150 * up; p.eyes = up > 0 ? 'spark' : 'squeeze'; p.mouth = 'grin'; p.mo = 1; p.sy *= 1 + 0.12 * up;
        if (t >= T.flop) { p.sy *= landSq(t, T.flop + i * 0.03, 0.3, 0.3, 3.6); p.lean = [-8, 6, -6, 8][i] * Math.sin((t - T.flop) * 10) * Math.exp(-(t - T.flop) * 2); p.eyes = 'squeeze'; }
        if (who === 'tuan') p.crownY = -40 * up;
      }
      p.blink = blinkAt(t, [B.poster + 0.9 + i * 0.1, B.poster + 3.6 + i * 0.13]);
      return p;
    };
    /**
     * Piika in the middle of the couch: it bounces with the four, looks at each label as it is stamped, lights up at
     * the line that names the sum, watches 大聪明 wind up and the tomato fly, laughs at the splat, winks, hops and flops.
     */
    const PEYE = [PSEAT.piika, PSEAT_Y - 60];
    const posePiika = t => {
      const p = { x: PSEAT.piika, y: PSEAT_Y, s: 0.5, sy: 1, lean: 0, eyes: 'happy', mouth: 'grin', mo: 1, look: [0, -6], antenna: 0, spark: 0 };
      const bob = Math.max(0, Math.sin(TAU * (t - B.poster) * 2 + 2));
      p.y -= 8 * bob; p.antenna = 5 * bob + 3 * Math.sin(t * 2.3);
      const li = T.labels.filter(x => t >= x - 0.1).length - 1;
      if (li >= 0 && t < T.allSay + 0.6) { const [, x, y] = PARTS[li], dx = x - PEYE[0], dy = y - PEYE[1], d = Math.hypot(dx, dy) || 1; p.look = [(dx / d) * 16, (dy / d) * 12]; p.eyes = 'dot'; }
      for (const tl of T.labels) { p.antenna += ring(t, tl, 12, 0.3, 3); p.sy *= landSq(t, tl, 0.08, 0.3, 3.4); }
      if (t >= T.allSay && t < T.allSay + 0.6) { p.eyes = 'wide'; p.spark = bump(t, T.allSay, 0.6); }
      if (t >= T.throw2 && t < T.wow) { p.eyes = 'wide'; p.mouth = 'o'; p.mo = 0.8; p.look = t < T.throw2 + 0.5 ? [16, -2] : [-16, -4]; }
      if (t >= T.wow && t < T.hop) {
        p.eyes = 'squeeze'; p.antenna += ring(t, T.wow, 20, 0.3, 3);
        p.lean = 6 * Math.sin((t - T.wow) * 16) * Math.exp(-(t - T.wow) * 1.2); p.y -= 18 * Math.abs(Math.sin((t - T.wow) * 9));
      }
      if (t >= T.climaxWink && t < T.climaxWink + 0.3) { p.eyes = 'wink'; p.spark = 0.7; p.lean = 0; }
      if (t >= T.hop) {
        const pu = bump(t, T.hop + 0.04, 0.44);
        Object.assign(p, { y: PSEAT_Y - 170 * pu, eyes: pu > 0 ? 'wide' : 'squeeze', spark: pu, look: [0, -6], lean: 0, sy: t >= T.flop ? landSq(t, T.flop + 0.08, 0.34, 0.3, 3.4) : 1.1 });
        p.antenna = ring(t, T.flop, 16, 0.3, 3) + (pu > 0 ? 14 * Math.sin(t * 30) : 0);
      }
      p.blink = blinkAt(t, [B.poster + 0.9, B.poster + 2.3, B.poster + 3.8, T.flop + 0.4]);
      return p;
    };
    return (lt, t) => {
      // 56.0: the impact frame and the snap back to the whole picture; 63.0: the poster goes away
      const snap = E.out3(prog(B.poster, B.poster + 0.3, t));
      const away = E.in3(prog(T.away, T.away + 0.5, t));
      const zoom = lerp(1.32, 1, snap) * lerp(1, 0.22, away);
      const q = quake(t), [ax, ay, lz] = lookAt(t), [ox, oy] = [FW * 0.5, FH * 0.6];
      // the look's push-in first, then the impact, the quake and the going away about the frame's (50%, 60%)
      all.style.transform = `translate(${f2(q.x + ox)}px,${f2(q.y - away * 260 + oy)}px) scale(${f2(zoom)}) rotate(${f2(away * -8)}deg) translate(${f2(-ox + (1 - lz) * ax)}px,${f2(-oy + (1 - lz) * ay)}px) scale(${f2(lz)})`;
      all.style.opacity = f2(1 - prog(T.away + 0.3, T.away + 0.5, t));
      bg.style.display = away > 0 ? 'none' : '';
      flash.style.display = t < B.poster + IMPACT || (t >= T.wow && t < T.wow + IMPACT) ? '' : 'none';
      const bk = 1 + 0.12 * Math.max(popK(t, B.poster), popK(t, T.wow));
      burstP.setAttribute('d', star(PST.x + 600, 380, 700 * bk, 470 * bk, 14, 3));
      pg.set(t, { videoT: loopVideo(t) });
      for (const who of WHO) pawns[who].set(pose(who, t));
      pk.set(posePiika(t));
      Pt.setBoil(t);
      cards.forEach(({ cp, ln }) => { cp.setBoil(t); ln.draw(t, B.poster + 0.2, 0.3); });
      dvGame.set(t); dvVid.set(loopVideo(t)); dvStack.set(t); dvCam.set(t);
      // voice rings on every beat
      rings.forEach((c, i) => {
        const [hx, hy] = head(WHO[i]), ph = ((t - B.poster) % 0.5) / 0.5;
        c.setAttribute('cx', hx); c.setAttribute('cy', f2(hy - 4)); c.setAttribute('r', f2(62 + 36 * ph)); c.setAttribute('opacity', f2((1 - ph) * 0.8));
        c.style.display = t >= T.hop ? 'none' : '';
      });
      // the six labels: stamped one a beat, standing until the line that names their sum has been read
      tags.forEach(({ el, x, y, r }, i) => {
        const q = t - T.labels[i], on = q >= 0 && t < T.climaxSay + 0.04;
        el.style.display = on ? '' : 'none';
        if (!on) return;
        el.style.left = f2(x - el.offsetWidth / 2) + 'px'; el.style.top = f2(y - el.offsetHeight / 2) + 'px';
        el.style.transform = `rotate(${r}deg) scale(${f2(stampK(q))})`;
        el.style.opacity = f2(1 - prog(T.climaxSay - 0.1, T.climaxSay + 0.04, t));
      });
      // the tomato: let go half a beat after the wind-up, home on the splat (T.wow)
      const tq = prog(T.throw2 + 0.5, T.wow, t);
      tomato.style.display = t >= T.throw2 + 0.5 && t < T.wow ? '' : 'none';
      if (t >= T.throw2 + 0.5 && t < T.wow) { const [x, y] = hop(t, T.throw2 + 0.5, T.wow, [PSEAT.cong - 40, 860], head('tuan'), 420); tomato.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) rotate(${f2(tq * 720)}) scale(2)`); }
      splat.style.display = t >= T.wow && t < T.hop + 0.4 ? '' : 'none';
      if (t >= T.wow) { const p = pose('tuan', t), [hx] = head('tuan'); splat.setAttribute('transform', `translate(${hx} ${f2(p.y - HEADK * PPK - 4)}) scale(${f2((1 + 0.3 * popK(t, T.wow)) * 1.4)})`); }
      // the splat: everything bursts at once
      conf.forEach((e, k) => {
        const o = ORIG[k % 6], qq = confSp[k % 6].at(Math.floor(k / 6), t - T.wow);
        if (!qq || qq.o <= 0) { e.style.display = 'none'; return; }
        e.style.display = ''; e.setAttribute('transform', `translate(${f2(o[0] + qq.x)} ${f2(o[1] + qq.y)}) rotate(${f2(qq.r)}) scale(${f2(qq.s * 1.6)})`); e.setAttribute('opacity', f2(qq.o));
      });
      // bullets across the page from the climax line on (while the labels stand, they would fly through them), one
      // a little faster than every beat
      bullets.forEach((el, i) => {
        const t0 = T.climaxSay + 0.1 + i * 0.4, qq = (t - t0) / 2.2;
        el.style.display = qq >= 0 && qq < 1 ? '' : 'none';
        if (qq >= 0 && qq < 1) { el.style.transform = `translateX(${f2(1900 - qq * 1150)}px)`; el.style.opacity = f2(1 - clamp((qq - 0.8) / 0.2)); }
      });
    };
  }, 22);
}

// ====================================================================================== 20–21 · the last claim and the end card
const ICON = { x: 960, y: 540, size: 300 };
export const END_TGT = [ICON.x + 20, ICON.y + 20];
const CARDE = { x: 240, y: 110 }; // the end card: the launcher's own face
// Piika over the room's right (clear of the couch when it fills the frame), on the couch arm, on the end card (where
// the launcher has its mark): its scales, and its feet on the card (screen px)
const PKS = [1.25, 1.15, 1.7];
const PEND = [CARDE.x + 1130, CARDE.y + 730];
/** Piika's body centre above its feet, in its own units (cast.js: the body box from 78 to 260, the feet at 292). */
const BODY_C = 123;
/** Its hops on the end card: this long in the air, this high (screen px), each landing on its beat (T.endHops). */
const HOP = { air: 0.26, lift: 80 };
/**
 * The license on the end card (card px): on the address's row, to its right. At the small lines' 60 px it would touch
 * the address or Piika's left foot (its squash before the turn reaches 1230 px of the frame), so it is set a size
 * smaller and pops from its middle, clear of both. `room` is the width its words may take: the label, popped to 1.2,
 * between the address and that foot (490 to 990 of the card), less its sides' padding; longer words take a smaller
 * size.
 */
const LIC = { x: 530, y: 692, size: 54, room: 376 };
// the room the last double-click opens (UI px of the page; screen px): first whole, then in on its couch strip
const RHALF = [UIW / 2, UIH / 2], STRIPC = [876, 634], ARM = [1156, 637]; // the strip's centre, the top of its right arm
// the room whole for half a beat, right of the said lines (its title would stand against 叫上朋友，), then in until
// its couch, full, spans the frame (the composer below the frame)
const ROOM1 = { k: 0.88, c: [1265, 600] }, ROOM2 = { k: 2.9, at: [930, 760] };
const PK1 = [1660, 610], PK2 = [ROOM2.at[0] + (ARM[0] - STRIPC[0]) * ROOM2.k, ROOM2.at[1] + (ARM[1] - STRIPC[1]) * ROOM2.k + 6];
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
  // the open right eye: [opacity, scaleY about its centre]
  eye: [[0, [1, 1]], [34, [1, 1]], [38, [0, 0.15]], [100, [0, 0.15]]],
  // the wink: [opacity, dashoffset]
  wink: [[0, [0, 1]], [34, [0, 1]], [38, [1, 1]], [44, [1, 0]], [100, [1, 0]]],
  // the two sparks: [opacity, translate x, translate y, scale, rotate], about the centres of their boxes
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

export function endScene(film, L) {
  film.scene('end', T.away, B.done + 1, root => {
    paperBg(root);
    const fx0 = frameSvg(root);
    const fieldE = s('path', { d: blobPath(1500, 760, 430, 81), fill: YEL, opacity: 0.85 }, fx0);
    // the icon on clean paper; Piika comes out of it
    const ico = box(root, ICON.x - ICON.size / 2, ICON.y - ICON.size / 2, ICON.size, ICON.size, { transformOrigin: '50% 100%' });
    badge(ico, ICON.size, 'fmBadgeEnd');
    // what it opens: the room page as the film made it at T.room, its couch strip full
    const rw = box(root, 0, 0, UIW, UIH, { transformOrigin: '0 0' });
    box(rw, 30, 34, UIW, UIH, { borderRadius: '30px', background: PINK, opacity: '0.9', mixBlendMode: 'multiply' });
    const RP = roomPage(rw, F, L, { W: UIW, H: UIH });
    RP.set({ present: 4, strip: true, heading: true });
    // the end card: the launcher, drawn as a print
    const card = box(root, CARDE.x, CARDE.y, UIW, UIH, { background: '#FFFFFF', borderRadius: '30px', border: `4px solid ${UI.ink}`, boxShadow: `14px 14px 0 ${MIS}`, transformOrigin: '50% 50%', transform: 'rotate(-1.2deg)' });
    [[-40, -26, -8], [UIW - 150, -30, 7]].forEach(([x, y, r]) => box(card, x, y, 210, 60, { background: YEL, opacity: '0.8', transform: `rotate(${r}deg)`, zIndex: 5, mixBlendMode: 'multiply' }));
    const lTop = box(card, 40, 30, null, 60, { display: 'flex', alignItems: 'center', gap: '14px', font: `800 34px ${F.ui}`, color: UI.ink });
    lTop.appendChild(ic('mark', { size: 50, color: UI.ink, sw: 2.2 }));
    h('span', { text: L.app }, lTop);
    // what Piik is, over the slogan as on the launcher; it stays to the last still, which carries the most important
    // information
    const eyebrow = box(card, 96, 128, null, null, {}, L.small.eyebrow);
    SMALLLOOK.style(eyebrow); eyebrow.style.left = '96px'; eyebrow.style.top = '128px';
    const rows = L.say.brand.split('\n').map((txt, li) => {
      const row = box(card, 96 + li * 0, 236 + li * 190, null, null, { whiteSpace: 'nowrap', transformOrigin: '0 50%' });
      const slab = SAYLOOK.slab(row, li);
      const stamps = SAYLOOK.stamps(row, txt, film.lang);
      SAYLOOK.styleRow(row, 170);
      return { row, slab, stamps, at: T.endCard + li * 0.25 };
    });
    // (the card holds what Piik is, the slogan, the address and the license, nothing more; the license lands on the
    // music's hits)
    const site = box(card, 100, 650, null, 130, { display: 'flex', alignItems: 'center', padding: '0 34px', border: `9px solid ${PINK}`, borderRadius: '18px', font: `900 96px ${F.brand}`, color: PINK, letterSpacing: '-0.01em', mixBlendMode: 'multiply', transformOrigin: '50% 50%', transform: 'rotate(-3deg)', background: 'rgba(255,255,255,.6)' }, L.small.site);
    // the license beside the address, in the small lines' look
    const lic = box(card, 0, 0, null, null, {}, L.small.license);
    const licSize = fitSize(L.small.license, z => `400 ${z}px ${F.say}`, LIC.size, LIC.room);
    SMALLLOOK.style(lic); Object.assign(lic.style, { left: LIC.x + 'px', top: LIC.y + 'px', fontSize: licSize + 'px', transformOrigin: '50% 50%' });
    const sv = frameSvg(root);
    const Pt = painter(sv, 'riso', { ...PAINTER, paper: PAPER });
    // the ring of Piika's turn into the mark, coming out from behind its body
    const markRing = s('circle', { cx: PEND[0], cy: f2(PEND[1] - BODY_C * PKS[2]), r: 10, fill: 'none', stroke: PINK, 'stroke-width': 16 }, sv);
    const pk = piika(Pt, s('g', {}, sv), { k: 1, body: PAPER });
    // once it has turned into the mark Piika wears the mark's face: its eyes, its wink and its sparks, in Piika's body
    // box (the mark ×10)
    const brand = s('g', {}, sv);
    s('circle', { cx: 114, cy: 175, r: 18.5, fill: Pt.line }, brand);
    const eyeR = s('circle', { cx: 206, cy: 175, r: 18.5, fill: Pt.line }, brand);
    // the wink drawn plain like the eyes (the line's boil filter would clip a stroke this thick to the arc's box)
    const wink = s('path', { d: 'M184 179c13-18.5 35-18.5 48 0', fill: 'none', stroke: Pt.line, 'stroke-width': 24, 'stroke-linecap': 'round', pathLength: 1, 'stroke-dasharray': 1 }, brand);
    const sparkG = s('g', { transform: 'scale(10)' }, brand);
    const sparks = BRAND.sparkD.map(d => s('path', { d, fill: '#f4c14d', stroke: '#d08a22', 'stroke-width': 1.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, sparkG));
    const burst = sparkEls(sv, 12);
    const burstSp = spray(97, 12, { dir: -90, cone: 220, speed: [500, 1000], g: 1600, drag: 2.2, life: 0.8 });
    /** Piika's eyes towards a point of the frame, from where it stands on the card. */
    const lookTo = ([x, y]) => { const dx = x - PEND[0], dy = y - (PEND[1] - BODY_C * PKS[2]), d = Math.hypot(dx, dy) || 1; return [(dx / d) * 16, (dy / d) * 12]; };
    const SITE_AT = [CARDE.x + 300, CARDE.y + 715], LIC_AT = [CARDE.x + LIC.x + 210, CARDE.y + LIC.y + 50];
    return (lt, t) => {
      Pt.setBoil(t);
      const iconOn = t >= T.away + 0.2 && t < T.lastClickB + 0.12;
      ico.style.display = iconOn ? '' : 'none';
      if (iconOn) {
        const k = spring(t - (T.away + 0.2), 0.45, 3.4);
        const pr = 1 - 0.14 * Math.max(pressK(t, T.lastClickA), pressK(t, T.lastClickB));
        const gone = t >= T.lastClickB ? 1 + 0.6 * prog(T.lastClickB, T.lastClickB + 0.12, t) : 1;
        ico.style.transform = `scale(${f2(k * pr * gone)})`;
        ico.style.opacity = f2(1 - prog(T.lastClickB, T.lastClickB + 0.12, t));
      }
      showSpray(burstSp, burst, t - T.lastClickB, ICON.x, ICON.y, 1.5);
      // the room: out of the icon as the launcher came out of the laptop at 8 s, whole on the first bar; in on its
      // couch strip on the second; gone under the end card
      const roomOn = t >= T.roomOpen && t < T.endCard;
      rw.style.display = roomOn ? '' : 'none';
      if (roomOn) {
        const ok = spring(t - T.roomOpen, 0.55, 2.8), push = E.io2(prog(T.lastPush, T.lastPush + 0.35, t));
        const k1 = ROOM1.k * lerp(0.12, 1, ok), q1 = Math.min(1.08, ok);
        const c1 = [lerp(ICON.x, ROOM1.c[0], q1), lerp(ICON.y, ROOM1.c[1], q1)];
        const k = lerp(k1, ROOM2.k, push);
        const ax = lerp(c1[0] + (STRIPC[0] - RHALF[0]) * k1, ROOM2.at[0], push), ay = lerp(c1[1] + (STRIPC[1] - RHALF[1]) * k1, ROOM2.at[1], push);
        rw.style.transform = `translate(${f2(ax - STRIPC[0] * k)}px,${f2(ay - STRIPC[1] * k)}px) scale(${k.toFixed(4)})`;
        // the four on the strip: a wave along the couch, up together as Piika lands, then with the beats
        RP.strip.seats.forEach((g, i) => {
          const up = bump(t, T.lastWave + i * 0.1, 0.32) + bump(t, T.lastSit, 0.34) + 0.6 * (bump(t, T.lastSit + 0.5, 0.26) + bump(t, T.lastSit + 1.0, 0.26));
          g.setAttribute('transform', `translate(0 ${f2(-10 * up)})`);
        });
      }
      // Piika: out of the icon onto the room's right, big; onto the couch's arm; onto the end card as itself, where it
      // hops on three beats, turns into the mark on the strongest hit and does the mark's gesture, its wink on the last
      const P0 = [ICON.x, ICON.y + 40], hopIn = T.lastSit - 0.36;
      let p = { show: false };
      if (t >= T.lastClickB && t < T.lastClickB + 0.32) {
        const q = prog(T.lastClickB, T.lastClickB + 0.32, t), [x, y] = hop(t, T.lastClickB, T.lastClickB + 0.32, P0, PK1, 300);
        p = { x, y, s: lerp(0.3, PKS[0], q), sy: 1.14, eyes: 'wide', mouth: 'grin', spark: 1, antenna: 20 * Math.sin(t * 50) * (1 - q), r: 14 * (1 - q) };
      }
      else if (t >= T.lastClickB + 0.32 && t < hopIn) {
        // standing over the room's right: pleased, a wink to the viewer, then down at the couch, nodding with the music
        // and laughing with the four's wave
        const nod = t >= T.lastClickB + 0.8 ? beatPulse(t) : 0, wink = t >= T.lastClickB + 0.7 && t < T.lastClickB + 1.05;
        const wave = t >= T.lastWave && t < T.lastWave + 0.5;
        p = {
          x: PK1[0], y: PK1[1] - 16 * bump(t, T.lastWave + 0.05, 0.3), s: PKS[0], sy: landSq(t, T.lastClickB + 0.32, 0.3, 0.3, 3.4) * (1 - 0.06 * nod),
          eyes: t < T.lastClickB + 0.62 ? 'squeeze' : wink ? 'wink' : wave ? 'squeeze' : 'happy', mouth: 'grin',
          look: wink ? [-4, -2] : [-12, 6], spark: wink ? bump(t, T.lastClickB + 0.7, 0.35) : 0,
          blink: blinkAt(t, [T.lastClickB + 1.6]), antenna: ring(t, T.lastClickB + 0.32, 18, 0.25, 3) + 10 * nod + 3 * Math.sin(t * 2.3),
        };
      }
      else if (t >= hopIn && t < T.lastSit) {
        const q = prog(hopIn, T.lastSit, t), [x, y] = hop(t, hopIn, T.lastSit, PK1, PK2, 220);
        p = { x, y, s: lerp(PKS[0], PKS[1], q), sy: 1.12, eyes: 'happy', mouth: 'grin', r: -10 * Math.sin(Math.PI * q), antenna: -12 };
      }
      else if (t >= T.lastSit && t < T.endCard - 0.3) {
        // on the couch's arm with the four: up with them as it lands, nodding with them, a sparkle on the bar's last beat
        const nod = t >= T.lastSit + 0.4 ? beatPulse(t) : 0;
        p = {
          x: PK2[0], y: PK2[1], s: PKS[1], sy: landSq(t, T.lastSit, 0.3, 0.3, 3.4) * (1 - 0.07 * nod), mouth: 'grin',
          eyes: t < T.lastSit + 0.35 ? 'squeeze' : t >= T.lastSit + 0.5 && t < T.lastSit + 0.9 ? 'wide' : 'happy',
          look: t >= T.lastSit + 0.5 && t < T.lastSit + 0.9 ? [-6, -4] : [-14, 2], spark: bump(t, T.lastSit + 0.5, 0.4),
          blink: blinkAt(t, [T.lastSit + 1.0]), antenna: ring(t, T.lastSit, 18, 0.25, 3) + 12 * nod,
        };
      }
      else if (t >= T.endCard - 0.3 && t < T.endCard + 0.1) { const q = prog(T.endCard - 0.3, T.endCard + 0.1, t), [x, y] = hop(t, T.endCard - 0.3, T.endCard + 0.1, PK2, PEND, 300); p = { x, y, s: lerp(PKS[1], PKS[2], q), sy: 1.12, eyes: 'happy', mouth: 'grin', r: 10 }; }
      else if (t >= T.endCard + 0.1 && t < T.toMark) {
        // on the card as itself, in the mark's place and size: three hops landing on three beats (stretched as it
        // leaves and arrives, squashed on landing and before it leaves, the antenna swinging after it); then alive but
        // still: a breath, its eyes on the address and on the license as each is stamped, a blink between; a wind-up
        const next = T.endHops.find(L => t < L), air = next != null && t >= next - HOP.air;
        const landed = [T.endCard + 0.1, ...T.endHops].filter(L => t >= L).pop();
        p = { x: PEND[0], y: PEND[1], s: PKS[2], sy: 1 + 0.012 * Math.sin(TAU * t / 2.1), eyes: 'happy', mouth: 'grin', mo: 0.85 };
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
        if (t >= T.endHops[2] + 0.25) {
          p.eyes = 'dot'; p.mo = 0.75;
          p.look = t >= T.site + 0.05 && t < T.license ? lookTo(SITE_AT) : t >= T.license + 0.05 && t < T.toMark - 0.2 ? lookTo(LIC_AT) : [0, 0];
          p.blink = blinkAt(t, [T.license - 0.06]);
        }
        const wind = E.in2(prog(T.toMark - 0.14, T.toMark, t));
        if (wind > 0) { p.sy *= 1 - 0.2 * wind; p.eyes = 'squeeze'; p.look = [0, 0]; }
      }
      else if (t >= T.toMark) {
        // its turn into the mark on the strongest hit: up out of the squash with a swell that settles, a ring out from
        // behind it; its cheeks and its mouth drop away and the eyes are the mark's; then the mark's own gesture
        const g = brandAt(t), gone = E.out2(prog(T.toMark, T.toMark + 0.12, t));
        p = {
          x: PEND[0], y: PEND[1], s: PKS[2] * (1 + ring(t, T.toMark, 0.1, 0.35, 3.2)), sy: 1 + ring(t, T.toMark, 0.2, 0.3, 3.4),
          eyes: 'none', mouth: gone < 1 ? 'grin' : 'none', mo: 0.75 * (1 - gone), blush: 0.9 * (1 - gone), antenna: g.antenna + ring(t, T.toMark, -16, 0.3, 3),
        };
        brand.setAttribute('transform', `translate(${f2(p.x)} ${f2(p.y)}) scale(${(p.s * p.sy ** -0.65).toFixed(4)} ${(p.s * p.sy).toFixed(4)}) translate(-160 -292)`);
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
      // the end card
      const ck = t < T.endCard ? 0 : spring(t - T.endCard, 0.6, 3.0);
      card.style.display = ck > 0.001 ? '' : 'none';
      if (ck > 0.001) card.style.transform = `translateY(${f2((1 - ck) * 300)}px) rotate(-1.2deg)`;
      fieldE.style.display = t >= T.endCard ? '' : 'none';
      rows.forEach(({ row, slab, stamps, at }) => {
        const lt2 = t - at;
        row.style.display = lt2 >= -0.02 ? '' : 'none';
        if (lt2 >= -0.02) SAYLOOK.animRow(slab, stamps, lt2, 0);
      });
      eyebrow.style.display = t >= T.endCard + 0.25 ? '' : 'none';
      if (t >= T.endCard + 0.25) SMALLLOOK.anim(eyebrow, t - T.endCard - 0.25, 0);
      site.style.display = t >= T.site ? 'flex' : 'none';
      if (t >= T.site) site.style.transform = `rotate(-3deg) scale(${f2(stampK(t - T.site))})`;
      lic.style.display = t >= T.license ? '' : 'none';
      if (t >= T.license) SMALLLOOK.anim(lic, t - T.license, 0);
    };
  }, 21);
}
