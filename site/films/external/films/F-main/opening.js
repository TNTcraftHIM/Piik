// F-main · the opening (0 to T.blast): three cuts on the first accents, the motion carried from one shot into the next
// (Nike's "You Can't Stop Us", Wieden+Kennedy, 2020). Three famous moments, each with a small joke of ours: 阿点's pen
// draws the Mona Lisa's smile as her last stroke and the painting winks on T.drawn, a sparkle flying off up and to the
// right while she cheers behind her screen; out of the sun's glint there a seagull dives and snatches 小圆's fries on
// T.bang (pier.js); the cut lands in 阿团's game still whipping left, his 360 stops on the brink with the fifth robot in
// his crosshair and his no-scope headshot lands on the payoff, the biggest of the three: the kill emblem at the bottom
// of his game lights its fifth triangle and its ring flashes gold, the warm glow, held through the hit stop (games.js
// draws the game). Then the camera pulls back onto him (room.js): his leap, 快看！, his mitt raised at his game; his
// hand to the mouse and the camera with it, into
// the empty TV of Piik's window (its Minimal room page) as the window opens round it, so that 开始分享 at the middle of
// its screen is big at his click. On the next downbeat the share bursts out (room.js) and 交给 Piik！ with it (main.js). This module draws the first shot (screen px, over everything) and, over the room under its
// camera, the warm glow, Piik's window, Piika in it and his cursor. Every frame is a pure function of film time
// (engine/ENGINE.md).
import { h, s } from '../../engine/core.js';
import { clamp, lerp, prog, E, spring, ring, pressK, clickScale, spray } from '../S-kit/kit.js';
import { painter, pawn, piika } from '../S-kit/cast.js';
import { drawPic } from './pics.js';
import { glowK } from './games.js';
import { T } from './story.js';
import { PAPER, BLUE, PINK, YEL, MIS, F, PAINTER, SPARKS, frameSvg, blobPath } from './look.js';
import { camCss, DOCK_W, DOCK_PK, DOCK_BTN, SHARE_BTN, P_SMALL, WIN_OPEN } from './room.js';
import { minimalPage, MIN } from './minimal.js';

const f2 = v => (+v).toFixed(2);
const FW = 1920, FH = 1080;
const show = (el, on) => { el.style.display = on ? '' : 'none'; };
const bump = (t, t0, d) => (t < t0 || t > t0 + d ? 0 : Math.sin((Math.PI * (t - t0)) / d));
const fourStar = k => `M0 ${f2(-k)}L${f2(0.26 * k)} ${f2(-0.26 * k)}L${f2(k)} 0L${f2(0.26 * k)} ${f2(0.26 * k)}L0 ${f2(k)}L${f2(-0.26 * k)} ${f2(0.26 * k)}L${f2(-k)} 0L${f2(-0.26 * k)} ${f2(-0.26 * k)}Z`;

// ---------------------------------------------------------------- the first shot: 阿点's Mona Lisa
/**
 * 阿点's evening (screen px), in the opening's cream air: one printed field in her home's colour behind her (homes.js),
 * her shelf and her plant, her desk; her laptop on it, close, its screen the 画板 (pics.js) with her Mona Lisa in its
 * middle on the frame's centre line (SCREEN_A: the screen's size, its top, the lid's bezel); her over the lid behind
 * it, her head and her cheer showing (DIAN: her pawn's size, how far her head stands over the lid, her cheer's hop).
 * The shot pushes in toward her over the top of the lid, so that the painting grows and her head stays in the frame,
 * and punches on the wink (PUSH_A: the push, the punch, the point it holds).
 */
const ROOM_A = { field: '#EDE3FF', desk: '#C9A2F2', shelf: '#D9C3F5', plant: '#4FCB7E', deck: '#C5CEEA' };
const SCREEN_A = { w: 1280, h: 800, top: 200, bezel: 15 };
const DIAN = { k: 2.7, over: 60, hop: 30 };
const PUSH_A = { k: 0.12, punch: 0.04, at: [960, 130] };
/**
 * The sparkle on the painting's wink (pink, so it never reads as a star of the painting's): its size, its spin, its
 * ring's radii and time, its sparks; it flies off up and to the right (FLY: where to, from when after the wink), where
 * the next shot's sun has its glint.
 */
const SPARKLE = { r: 58, spin: 50, ring: [30, 230, 0.3], sparks: 8 };
const FLY = { to: [2080, -140], from: 0.08 };

function drawingShot(root) {
  const cam = h('div', { class: 'abs' }, root);
  Object.assign(cam.style, { left: '0px', top: '0px', width: FW + 'px', height: FH + 'px', transformOrigin: `${PUSH_A.at[0]}px ${PUSH_A.at[1]}px` });
  const svg = frameSvg(cam);
  const Pt = painter(svg, 'riso', { ...PAINTER, paper: PAPER });
  s('rect', { width: FW, height: FH, fill: PAPER }, svg);
  // the screen first, so that everything stands round it: the painting's middle on the frame's centre line
  const { w: sw, h: sh, top: sy, bezel: bz } = SCREEN_A;
  const screen = s('svg', { width: sw, height: sh, viewBox: `0 0 ${sw} ${sh}`, style: 'overflow:hidden' });
  const pic = drawPic(screen, sw, sh);
  const u = sh / 100, sx = 960 - pic.mid * u;
  screen.setAttribute('x', f2(sx)); screen.setAttribute('y', f2(sy));
  const lidTop = sy - bz, yb = sy + sh + bz + 8, deskY = yb + 32;
  const at = ([x, y]) => [sx + x * u, sy + y * u];
  const eye = at(pic.eye);
  s('path', { d: blobPath(960, lidTop + 60, 640, 41), fill: ROOM_A.field, opacity: 0.9 }, svg);
  const props = s('g', {}, svg);
  Pt.shape(props, 'rect', { x: 40, y: deskY - 420, width: 230, height: 420, rx: 12 }, ROOM_A.shelf, { lineW: 6 });
  for (let r = 0; r < 2; r++) for (let b = 0; b < 3; b++) s('rect', { x: 66 + b * 66, y: deskY - 392 + r * 200, width: 44, height: 150 + (b % 2) * 18, rx: 8, fill: [PINK, YEL, BLUE][(b + r) % 3], opacity: 0.85 }, props);
  Pt.shape(props, 'path', { d: `M1760 ${f2(deskY)}l-22-100h124l-22 100Z` }, PINK, { lineW: 6 });
  Pt.shape(props, 'path', { d: `M1800 ${f2(deskY - 100)}c-66-66-45-158 0-200c45 42 66 134 0 200Z` }, ROOM_A.plant, { lineW: 6 });
  // her, behind the lid with her head over it; the laptop: the lid round the screen, the deck; the desk
  const dian = pawn(Pt, s('g', {}, svg), 'dian', { k: DIAN.k });
  const feetY = lidTop - DIAN.over + 86 * DIAN.k;
  const lap = s('g', {}, svg);
  Pt.shape(lap, 'rect', { x: sx - bz, y: lidTop, width: sw + 2 * bz, height: sh + 2 * bz + 8, rx: 22 }, BLUE, { lineW: 6 });
  Pt.shape(lap, 'path', { d: `M${f2(sx - 64)} ${f2(yb)}H${f2(sx + sw + 64)}l22 32H${f2(sx - 86)}Z` }, ROOM_A.deck, { lineW: 6 });
  lap.appendChild(screen);
  Pt.shape(svg, 'rect', { x: -20, y: deskY, width: FW + 40, height: FH - deskY + 40 }, ROOM_A.desk, { lineW: 6 });
  // the sparkle on the wink: its ring, the star, its sparks
  const fx = s('g', {}, svg);
  const ringEl = s('circle', { cx: eye[0], cy: eye[1], r: 1, fill: 'none', stroke: PINK }, fx);
  const spark = s('g', {}, fx);
  s('path', { d: fourStar(1), fill: BLUE, opacity: 0.85, transform: 'translate(0.08 0.07)' }, spark);
  s('path', { d: fourStar(1), fill: PINK, stroke: BLUE, 'stroke-width': 0.06, 'stroke-linejoin': 'round' }, spark);
  const sp = spray(31, SPARKLE.sparks, { x: eye[0], y: eye[1], dir: -60, cone: 300, speed: [500, 900], g: 900, drag: 2.4, life: 0.5, size: [0.8, 1.3] });
  const bits = Array.from({ length: SPARKLE.sparks }, (_, k) => s('path', { d: fourStar(16), fill: SPARKS[k % 3] }, fx));
  return (lt, t) => {
    Pt.setBoil(t);
    pic.set(t, t);
    // her: eyes down on her work; on the wink her cheer, a hop with her hands up over the lid
    const q = t - T.drawn, done = q >= 0, up = done ? spring(q, 0.5, 3.4) : 0;
    dian.set({
      x: 960, y: feetY - DIAN.hop * bump(t, T.drawn, 0.3), sy: 1 + 0.012 * Math.sin(t * 5), phones: false,
      eyes: done ? (q < 0.12 ? 'spark' : 'happy') : 'dot', look: done ? [0, 0] : [-1, 3.4], mouth: done ? 'grin' : 'flat', mo: done ? 1 : 0.4,
      hands: { L: [lerp(-44, -58, up), lerp(-30, -92, up)], R: [lerp(44, 58, up), lerp(-30, -92, up)] }, blush: done ? 1 : 0,
    });
    // the sparkle: on the wink, then off up and to the right
    const fq = E.in2(clamp((q - FLY.from) / (T.cuts[0] - T.drawn - FLY.from)));
    show(spark, done);
    if (done) spark.setAttribute('transform', `translate(${f2(lerp(eye[0], FLY.to[0], fq))} ${f2(lerp(eye[1], FLY.to[1], fq))}) rotate(${f2(SPARKLE.spin * q + 200 * fq)}) scale(${f2(SPARKLE.r * spring(q, 0.4, 4) * (1 - 0.4 * fq))})`);
    const rq = q / SPARKLE.ring[2];
    show(ringEl, rq >= 0 && rq < 1);
    if (rq >= 0 && rq < 1) { ringEl.setAttribute('r', f2(lerp(SPARKLE.ring[0], SPARKLE.ring[1], E.out3(rq)))); ringEl.setAttribute('stroke-width', f2(14 * (1 - rq))); }
    bits.forEach((e, k) => {
      const b = done ? sp.at(k, q) : null;
      if (!b || b.o <= 0) { e.style.display = 'none'; return; }
      e.style.display = ''; e.setAttribute('transform', `translate(${f2(b.x)} ${f2(b.y)}) rotate(${f2(b.r)}) scale(${f2(b.s)})`); e.setAttribute('opacity', f2(b.o));
    });
    cam.style.transform = `scale(${(1 + PUSH_A.k * t / T.cuts[0] + PUSH_A.punch * Math.max(0, ring(t, T.drawn, 1, 0.35, 3))).toFixed(4)})`;
  };
}

// ---------------------------------------------------------------- the third shot, over the room
/** The warm glow over all on the payoff (cream, never white; its strength: glowK). */
const GLOW_BG = 'radial-gradient(ellipse at 50% 40%, rgba(255,243,208,1) 0%, rgba(255,243,208,.6) 45%, rgba(255,243,208,0) 85%)';
/**
 * Piik's window as he opens it to share: open as his hand has taken the mouse, on the first frame after 快看！ is gone
 * (main.js: T.mouse + 0.12), so the two never stand together; it grows round 开始分享, which stays where the camera
 * pushes in (its spring, its first size); Piika's hop on the click (its length, its lift in its own units, its growth;
 * its body's middle over its feet; its ring's radii, line and length).
 */
const WIN = { at: WIN_OPEN, spring: [0.72, 4.4], from: 0.72 };
const PK_POP = { d: 0.2, lift: 118, grow: 0.25, mid: 123, ring: [140, 230], ringW: 14, ringD: 0.3 };
/**
 * His cursor (the product's arrow, in its path units: CURSOR.k world px each): it comes up from his shooter left of
 * the window (page px) as his hand takes the mouse, onto 开始分享 just before the click, its tip at the words' end so
 * that the arrow leaves them readable (page px); the ring of its click (world px).
 */
const CURSOR = { k: 0.25, in: T.mouse + 0.04, from: [-260, 560], to: [814, 396], ring: [1.3, 6.2], ringW: 0.9 };
/** The light behind 开始分享 once clicked (page px): its size round the button, on the TV's screen. */
const LIGHT = { w: 680, h: 380 };

/** A div under the room's camera (world px) for the opening's layer. */
function camDiv(root) {
  const cam = h('div', { class: 'abs' }, root);
  Object.assign(cam.style, { width: FW + 'px', height: FH + 'px', transformOrigin: '0 0' });
  return { cam, place: t => { const css = camCss(t); cam.style.transform = css.transform; cam.style.translate = css.translate; } };
}

/** Piik's window, Piika in it and his cursor; the glow. */
function shotLayer(root, L) {
  const { cam, place } = camDiv(root);
  // Piik's window on his laptop: the room page before anything is shared (the empty TV, its greeting and 开始分享),
  // its print plate under it, the button's light behind it on the TV's screen once clicked
  const win = h('div', { class: 'abs' }, cam);
  Object.assign(win.style, { left: '0px', top: '0px', width: MIN.W + 'px', height: MIN.H + 'px', transformOrigin: '0 0', pointerEvents: 'none' });
  const plate = h('div', { class: 'abs' }, win);
  Object.assign(plate.style, { left: '34px', top: '30px', width: MIN.W + 'px', height: MIN.H + 'px', borderRadius: '28px', background: MIS });
  const pg = minimalPage(win, F, L);
  pg.set({ present: 1 });
  const lightEl = h('div', { class: 'abs' }, pg.screen);
  const [lx, ly] = [SHARE_BTN[0] - MIN.line - MIN.pic.x, SHARE_BTN[1] - MIN.line - MIN.pic.y];
  Object.assign(lightEl.style, { left: f2(lx - LIGHT.w / 2) + 'px', top: f2(ly - LIGHT.h / 2) + 'px', width: LIGHT.w + 'px', height: LIGHT.h + 'px', transformOrigin: '50% 50%', pointerEvents: 'none', background: 'radial-gradient(ellipse at 50% 50%, rgba(255,225,77,.92) 0%, rgba(255,225,77,.42) 44%, rgba(255,225,77,0) 70%)' });
  const raySvg = s('svg', { viewBox: `-340 -190 ${LIGHT.w} ${LIGHT.h}`, width: LIGHT.w, height: LIGHT.h, style: 'position:absolute;left:0;top:0;overflow:visible;display:block' }, lightEl);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2, da = 0.085, r0 = 78, r1 = i % 2 ? 235 : 300;
    const d = `M${f2(Math.cos(a - da) * r0)} ${f2(Math.sin(a - da) * r0)}L${f2(Math.cos(a) * r1)} ${f2(Math.sin(a) * r1)}L${f2(Math.cos(a + da) * r0)} ${f2(Math.sin(a + da) * r0)}Z`;
    s('path', { d, fill: i % 2 ? PINK : YEL, opacity: i % 2 ? 0.28 : 0.72 }, raySvg);
  }
  pg.screen.insertBefore(lightEl, pg.screen.firstChild);
  // over the window: Piika in its stage, his cursor and its click's ring
  const over = frameSvg(cam, 'pointer-events:none');
  const Pw = painter(over, 'riso', { ...PAINTER, paper: PAPER });
  const pkw = piika(Pw, s('g', {}, over), { k: 1, body: PAPER });
  const pkRing = s('circle', { r: 10, fill: 'none', stroke: PINK }, over);
  const cur = s('g', {}, over);
  s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: MIS, transform: 'translate(1.6 1.6)' }, cur);
  s('path', { d: 'M3 2v21l5.6-5.2 3.6 8.2 3.8-1.7-3.6-8h7.6Z', fill: BLUE, stroke: PAPER, 'stroke-width': 2, 'stroke-linejoin': 'round' }, cur);
  const curRing = s('circle', { r: 1, fill: 'none', stroke: PINK }, over);
  const glow = h('div', { class: 'abs' }, root);
  Object.assign(glow.style, { left: '0px', top: '0px', width: FW + 'px', height: FH + 'px', background: GLOW_BG, pointerEvents: 'none' });
  /** A point of the page (page px) on his laptop while the window stands at size k round its share button. */
  const page = ([x, y], k = 1) => [DOCK_BTN[0] + (x - SHARE_BTN[0]) * DOCK_W.s * k, DOCK_BTN[1] + (y - SHARE_BTN[1]) * DOCK_W.s * k];

  return (lt, t) => {
    place(t);
    Pw.setBoil(t);
    // the payoff's warm glow
    const gk = glowK(t, T.payoff);
    glow.style.display = gk > 0 ? '' : 'none';
    if (gk > 0) glow.style.opacity = f2(gk);
    // Piik's window: it opens round 开始分享 once 快看！ is gone; the click presses the button and lights it
    const open = t >= WIN.at, k = open ? WIN.from + (1 - WIN.from) * spring(t - WIN.at, ...WIN.spring) : 0;
    win.style.display = open ? '' : 'none';
    if (open) {
      const [x0, y0] = page([0, 0], k);
      win.style.transform = `translate(${f2(x0)}px,${f2(y0)}px) scale(${(DOCK_W.s * k).toFixed(5)})`;
      const lit = t >= T.shareClick;
      pg.set({ present: 1, sharePress: pressK(t, T.shareClick) });
      if (lit) pg.shareBtn.style.boxShadow = `0 0 0 7px ${YEL}, 0 0 0 11px ${BLUE}`;
      lightEl.style.display = lit ? '' : 'none';
      if (lit) { const q = t - T.shareClick; lightEl.style.opacity = f2(0.75 + 0.25 * Math.sin(q * 26)); lightEl.style.transform = `scale(${f2(1 + 0.25 * E.out2(clamp(q / 0.12)))})`; }
    }
    // Piika in the window beside the TV: it grows in with the window and pops up on the click, back on its feet for the burst
    const popQ = t - T.shareClick, popped = popQ >= 0, hop = popped ? Math.sin(Math.PI * clamp(popQ / PK_POP.d)) : 0;
    const pk = P_SMALL * k, [pkx, pky] = [DOCK_BTN[0] + k * (DOCK_PK[0] - DOCK_BTN[0]), DOCK_BTN[1] + k * (DOCK_PK[1] - DOCK_BTN[1])];
    pkw.set({
      show: open, x: pkx, y: pky - PK_POP.lift * pk * hop, s: pk * (1 + PK_POP.grow * hop),
      sy: popped ? 1 + ring(t, T.shareClick, 0.18, 0.3, 4) : 1 + 0.02 * Math.sin(t * 3),
      eyes: popped ? 'wide' : 'dot', mouth: popped ? 'grin' : 'smile', mo: popped ? 1 : 0.5, look: popped ? [0, -4] : [-6, 4],
      antenna: popped ? ring(t, T.shareClick, 22, 0.3, 3) : 4 * Math.sin(t * 2.2), spark: popped ? 1 : 0,
    });
    const rq = popQ / PK_POP.ringD;
    pkRing.style.display = rq >= 0 && rq < 1 ? '' : 'none';
    if (rq >= 0 && rq < 1) {
      pkRing.setAttribute('cx', f2(pkx)); pkRing.setAttribute('cy', f2(pky - PK_POP.mid * P_SMALL));
      pkRing.setAttribute('r', f2(P_SMALL * (PK_POP.ring[0] + PK_POP.ring[1] * E.out3(rq)))); pkRing.setAttribute('stroke-width', f2(P_SMALL * PK_POP.ringW * (1 - rq)));
    }
    // his cursor: up onto 开始分享 as his hand takes the mouse; the click
    const curOn = t >= CURSOR.in;
    cur.style.display = curOn ? '' : 'none';
    curRing.style.display = 'none';
    if (curOn) {
      const [fx, fy] = page(CURSOR.from), [tx, ty] = page(CURSOR.to, open ? k : 1);
      const q = E.io3(prog(CURSOR.in, T.shareClick - 0.04, t)), bow = 3 * Math.sin(Math.PI * q);
      const x = lerp(fx, tx, q) - bow * 0.4, y = lerp(fy, ty, q) - bow;
      cur.setAttribute('transform', `translate(${f2(x)} ${f2(y)}) scale(${f2(CURSOR.k * clickScale(t, T.shareClick))}) translate(-3 -2)`);
      const cq2 = (t - T.shareClick) / 0.28;
      if (cq2 >= 0 && cq2 < 1) {
        curRing.style.display = '';
        curRing.setAttribute('cx', f2(x + 0.6)); curRing.setAttribute('cy', f2(y + 0.5));
        curRing.setAttribute('r', f2(CURSOR.ring[0] + CURSOR.ring[1] * E.out3(cq2))); curRing.setAttribute('stroke-width', f2(CURSOR.ringW * (1 - cq2)));
      }
    }
  };
}

/** Registers the opening's first shot (over everything) and its layer over the room in the third. */
export function openingScene(film, L) {
  film.scene('drawing', 0, T.cuts[0], root => drawingShot(root), 14);
  film.scene('opening', T.cuts[1], T.blast, root => shotLayer(root, L), 12);
}
